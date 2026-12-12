import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AudioSentenceItem, CandidateItem } from '@/api'

const RATE = 24000
const BIN = 256                 // 每个峰值桶覆盖的采样数
const SEEK_EPSILON = 120        // 句首定位时多走 ~5ms，避免浮点误差落进上一句
const MAX_ZOOM = 16
// 角色配色（按角色序号取模）。画布里没法用 Tailwind class，所以用固定色板
export const PALETTE = ['#f472b6', '#38bdf8', '#34d399', '#fbbf24', '#a78bfa', '#fb923c', '#2dd4bf', '#f87171']

export type Segment = { id: string; start: number; end: number }
export type ReviewPreview = { id: string; candidate: CandidateItem }
type Snapshot = { url: string; segments: Segment[]; peaks: Float32Array; frames: number; delta: number }

export interface ReviewTimelineOptions {
  /** 句子 → 角色配色序号（与页面其他位置一致） */
  toneOf?: (s: AudioSentenceItem) => number
  /** 右侧面板选中的句子，在波形上画描边 */
  selectedId?: string | null
}

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi)

export function locate(segments: Segment[], frame: number) {
  let lo = 0, hi = segments.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    if (frame < segments[mid].start) hi = mid - 1
    else if (frame >= segments[mid].end) lo = mid + 1
    else return segments[mid]
  }
  return segments[Math.min(lo, segments.length - 1)]
}

export function wav(clips: Float32Array[]) {
  const frames = clips.reduce((n, c) => n + c.length, 0)
  const bytes = new ArrayBuffer(44 + frames * 2), v = new DataView(bytes)
  const str = (at: number, s: string) => [...s].forEach((c, i) => v.setUint8(at + i, c.charCodeAt(0)))
  str(0, 'RIFF'); v.setUint32(4, 36 + frames * 2, true); str(8, 'WAVE'); str(12, 'fmt ')
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true)
  v.setUint32(24, RATE, true); v.setUint32(28, RATE * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true)
  str(36, 'data'); v.setUint32(40, frames * 2, true)
  let offset = 44
  for (const clip of clips) {
    for (let i = 0; i < clip.length; i++) {
      const sample = Math.max(-1, Math.min(1, clip[i]))
      v.setInt16(offset, Math.round(sample * (sample < 0 ? 32768 : 32767)), true)
      offset += 2
    }
  }
  return new Blob([bytes], { type: 'audio/wav' })
}

function readPrimary(el: Element) {
  const raw = getComputedStyle(el).getPropertyValue('--primary').trim()
  if (!raw) return '#f472b6'
  return /^[\d.]+\s+[\d.]+%\s+[\d.]+%/.test(raw) ? `hsl(${raw})` : raw
}

export function useReviewTimeline(
  sentences: AudioSentenceItem[],
  onSentence: (id: string) => void,
  options: ReviewTimelineOptions = {},
) {
  const audio = useRef<HTMLAudioElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const cache = useRef(new Map<string, Float32Array>())
  const current = useRef<Snapshot | null>(null)
  const lastSentence = useRef<string | null>(null)
  const anchor = useRef<{ id?: string; offset: number; playing: boolean }>({ offset: 0, playing: false })
  const [preview, setPreview] = useState<ReviewPreview | null>(null)
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const [progress, setProgress] = useState('')
  const [error, setError] = useState('')
  const [zoom, setZoomState] = useState(1)
  const [pan, setPan] = useState(0)
  const [retryCount, setRetryCount] = useState(0)

  // 给 rAF / 事件回调读最新值，避免它们因为参数变化反复重建
  const live = useRef({ sentences, preview, onSentence, options, zoom, pan })
  live.current = { sentences, preview, onSentence, options, zoom, pan }

  const keyOf = (s: AudioSentenceItem, c: CandidateItem | null) =>
    c ? `cand:${c.asset_id ?? c.play_url ?? c.candidate_id}` : (s.current_asset_id ?? s.play_url ?? '')

  // 只有“实际音频内容”变了才重建时间轴。play_url 是签名链接，每次 load 都可能变，不能当依赖
  const signature = useMemo(
    () =>
      sentences.map(s => `${s.audio_sentence_id}:${s.current_asset_id ?? s.play_url ?? ''}:${s.play_url ? 1 : 0}`).join('|') +
      (preview ? `|P:${preview.id}:${preview.candidate.candidate_id}` : ''),
    [sentences, preview],
  )

  // ---------------------------------------------------------------- build
  useEffect(() => {
    const { sentences, preview } = live.current
    if (!sentences.length) return
    const controller = new AbortController()
    let cancelled = false
    const ctx = new AudioContext({ sampleRate: RATE })
    setError(''); setProgress('准备解码…')

    async function build() {
      if (sentences.some(s => !s.play_url)) throw new Error('部分句子尚无音频，请生成完成后重试')
      const clips: Float32Array[] = new Array(sentences.length)
      const used: string[] = []
      let next = 0, done = 0
      await Promise.all(Array.from({ length: Math.min(4, sentences.length) }, async () => {
        while (next < sentences.length) {
          const i = next++, s = sentences[i]
          const candidate = preview?.id === s.audio_sentence_id ? preview.candidate : null
          const key = keyOf(s, candidate)
          used.push(key)
          let pcm = cache.current.get(key)
          if (!pcm) {
            const url = candidate ? candidate.play_url : s.play_url
            if (!url) throw new Error('候选尚无可播放音频')
            const response = await fetch(url, { signal: controller.signal })
            if (!response.ok) throw new Error(`音频加载失败 HTTP ${response.status}`)
            const buffer = await ctx.decodeAudioData(await response.arrayBuffer())
            pcm = new Float32Array(buffer.length)
            const channels = buffer.numberOfChannels
            for (let ch = 0; ch < channels; ch++) {
              const data = buffer.getChannelData(ch)
              for (let j = 0; j < pcm.length; j++) pcm[j] += data[j] / channels
            }
            if (!cancelled) cache.current.set(key, pcm)
          }
          clips[i] = pcm
          if (!cancelled) setProgress(`解码 ${++done}/${sentences.length}`)
        }
      }))
      if (cancelled) return

      let frames = 0
      const segments = clips.map((pcm, i) => {
        const start = frames
        frames += pcm.length
        return { id: sentences[i].audio_sentence_id, start, end: frames }
      })
      const peaks = new Float32Array(Math.ceil(frames / BIN))
      let at = 0
      for (const pcm of clips) {
        for (let j = 0; j < pcm.length; j++, at++) {
          const bin = Math.floor(at / BIN), v = Math.abs(pcm[j])
          if (v > peaks[bin]) peaks[bin] = v
        }
      }

      // 换轴前记录“句子 + 句内偏移”作为锚点，新音频 loadedmetadata 后恢复
      const a = audio.current, old = current.current
      if (a && old) {
        const frame = a.currentTime * RATE, seg = locate(old.segments, frame)
        anchor.current = { id: seg?.id, offset: frame - (seg?.start ?? 0), playing: !a.paused }
        a.pause()
      }

      // 相对原音频的总时长变化；原片段不在缓存时退回 duration_ms
      const original = sentences.reduce(
        (sum, s) => sum + (cache.current.get(keyOf(s, null))?.length ?? Math.round(((s.duration_ms ?? 0) / 1000) * RATE)),
        0,
      )
      const result: Snapshot = {
        url: URL.createObjectURL(wav(clips)),
        segments, frames, peaks,
        delta: preview ? (frames - original) / RATE : 0,
      }
      current.current = result
      setSnapshot(result)
      setProgress('')

      // 只保留当前用到的 + 各句原片段（撤销预演不用重新解码），其余释放
      const keep = new Set([...used, ...sentences.map(s => keyOf(s, null))])
      for (const k of cache.current.keys()) if (!keep.has(k)) cache.current.delete(k)
    }

    void build()
      .catch((e: unknown) => {
        if (!cancelled) { setError(e instanceof Error ? e.message : '音频加载失败'); setProgress('') }
      })
      .finally(() => void ctx.close().catch(() => {}))
    return () => { cancelled = true; controller.abort() }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature, retryCount])

  useEffect(() => {
    if (!snapshot) return
    return () => URL.revokeObjectURL(snapshot.url)
  }, [snapshot])

  // ---------------------------------------------------------------- zoom
  /** 以 ratio（0~1，视口内位置）处的帧为焦点缩放，焦点位置保持不动 */
  const applyZoom = useCallback((z: number, ratio = 0.5) => {
    const snap = current.current
    const next = clamp(z, 1, MAX_ZOOM)
    if (!snap) { setZoomState(next); return }
    const { zoom, pan } = live.current
    const span = snap.frames / zoom, start = pan * (snap.frames - span)
    const focus = start + ratio * span
    const newSpan = snap.frames / next, room = snap.frames - newSpan
    setZoomState(next)
    setPan(room > 0 ? clamp((focus - ratio * newSpan) / room, 0, 1) : 0)
  }, [])

  // ---------------------------------------------------------------- clock + paint
  useEffect(() => {
    if (!snapshot) return
    const snap = snapshot
    const byId = new Map(live.current.sentences.map(s => [s.audio_sentence_id, s]))
    const st = { lastFrame: -1, lastPan: -1, wasVisible: true, key: '' }
    let primary: string | null = null
    let bound: HTMLCanvasElement | null = null
    let raf = 0

    const onWheel = (e: WheelEvent) => {
      const c = bound
      if (!c) return
      const rect = c.getBoundingClientRect()
      const { zoom, pan } = live.current
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault()
        applyZoom(zoom * Math.exp(-e.deltaY * 0.01), clamp((e.clientX - rect.left) / rect.width, 0, 1))
      } else if (zoom > 1 && (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY))) {
        e.preventDefault()
        const span = snap.frames / zoom, room = snap.frames - span
        const d = e.deltaX || e.deltaY
        if (room > 0) setPan(clamp(pan + ((d / rect.width) * span) / room, 0, 1))
      }
    }

    const paint = (c: HTMLCanvasElement, frame: number, start: number, span: number, playingId: string | undefined) => {
      const { options, preview } = live.current
      const dpr = window.devicePixelRatio || 1
      const w = c.clientWidth, h = c.clientHeight
      if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
        c.width = Math.round(w * dpr); c.height = Math.round(h * dpr)
      }
      const g = c.getContext('2d')
      if (!g) return
      primary ??= readPrimary(c)
      g.setTransform(dpr, 0, 0, dpr, 0, 0)
      g.clearRect(0, 0, w, h)

      const top = 14, mid = top + (h - top - 4) / 2, amp = (h - top - 4) / 2 - 1
      const viewEnd = start + span
      g.font = '10px ui-monospace, SFMono-Regular, monospace'
      g.textBaseline = 'top'

      for (const seg of snap.segments) {
        if (seg.end <= start || seg.start >= viewEnd) continue
        const sentence = byId.get(seg.id)
        const x0 = ((seg.start - start) / span) * w, x1 = ((seg.end - start) / span) * w
        const color = PALETTE[(options.toneOf && sentence ? options.toneOf(sentence) : 0) % PALETTE.length]
        const isPlaying = seg.id === playingId
        const isSelected = seg.id === options.selectedId
        const isPreview = preview?.id === seg.id

        // 底色块
        g.globalAlpha = isPlaying ? 0.2 : isSelected ? 0.12 : 0.06
        g.fillStyle = color
        g.fillRect(x0, 0, x1 - x0, h)

        // 波形（本句颜色）
        g.globalAlpha = isPlaying ? 1 : 0.75
        for (let x = Math.max(0, Math.floor(x0)); x < Math.min(w, Math.ceil(x1)); x++) {
          const from = Math.floor((start + (x / w) * span) / BIN), to = Math.ceil((start + ((x + 1) / w) * span) / BIN)
          let p = 0
          for (let b = from; b <= to; b++) p = Math.max(p, snap.peaks[b] ?? 0)
          g.fillRect(x, mid - p * amp, 1, Math.max(1, p * amp * 2))
        }

        // 边界线
        g.globalAlpha = 0.35
        g.fillStyle = '#94a3b8'
        if (x0 >= 0 && x0 <= w) g.fillRect(Math.round(x0), 0, 1, h)

        // 当前句顶部色条 / 选中句描边 / 预演句虚线框
        if (isPlaying) { g.globalAlpha = 1; g.fillStyle = color; g.fillRect(x0, 0, x1 - x0, 3) }
        if (isSelected) { g.globalAlpha = 0.7; g.strokeStyle = color; g.lineWidth = 1; g.setLineDash([]); g.strokeRect(x0 + 0.5, 0.5, x1 - x0 - 1, h - 1) }
        if (isPreview) { g.globalAlpha = 1; g.strokeStyle = '#f59e0b'; g.lineWidth = 1.5; g.setLineDash([4, 3]); g.strokeRect(x0 + 1, 1.5, x1 - x0 - 2, h - 3); g.setLineDash([]) }

        // 序号标签（块够宽才画）
        if (sentence && x1 - x0 > 28) {
          g.globalAlpha = isPlaying ? 1 : 0.7
          g.fillStyle = color
          g.fillText(`#${sentence.sequence}`, clamp(x0, 0, x1 - 26) + 4, 4)
        }
      }

      // 播放游标
      const px = ((frame - start) / span) * w
      if (px >= -2 && px <= w + 2) {
        g.globalAlpha = 1
        g.fillStyle = primary
        g.fillRect(px - 1, 0, 2, h)
        g.beginPath(); g.moveTo(px - 4, 0); g.lineTo(px + 4, 0); g.lineTo(px, 6); g.closePath(); g.fill()
      }
      g.globalAlpha = 1
    }

    const tick = () => {
      raf = requestAnimationFrame(tick)
      const a = audio.current, c = canvas.current
      if (!a) return
      const { zoom, pan, onSentence, options, preview } = live.current

      // 画布元素可能被卸载重建（如出错页），每帧确认滚轮监听绑在当前元素上
      if (c !== bound) {
        bound?.removeEventListener('wheel', onWheel)
        bound = c
        c?.addEventListener('wheel', onWheel, { passive: false })
      }

      const frame = a.currentTime * RATE
      const seg = locate(snap.segments, frame)
      if (seg && seg.id !== lastSentence.current) { lastSentence.current = seg.id; onSentence(seg.id) }
      if (!c || !c.clientWidth || !c.clientHeight) return

      const span = snap.frames / zoom
      let start = pan * (snap.frames - span)
      const visible = frame >= start && frame <= start + span
      // 放大时播放游标/定位跳出视口 → 翻页（用户自己拖平移条时不抢）
      if (zoom > 1 && frame !== st.lastFrame && pan === st.lastPan && st.wasVisible && !visible) {
        start = clamp(frame - span * 0.1, 0, snap.frames - span)
        setPan(start / (snap.frames - span))
      }
      st.wasVisible = visible
      st.lastFrame = frame
      st.lastPan = pan

      const key = [Math.round(frame), zoom, start, c.clientWidth, c.clientHeight, window.devicePixelRatio, seg?.id, options.selectedId, preview?.id].join()
      if (key === st.key) return    // 暂停且无交互时不重画
      st.key = key
      paint(c, frame, start, span, seg?.id)
    }
    tick()
    return () => { cancelAnimationFrame(raf); bound?.removeEventListener('wheel', onWheel) }
  }, [snapshot, applyZoom])

  // ---------------------------------------------------------------- actions
  const seek = (id: string) => {
    const s = current.current?.segments.find(s => s.id === id)
    if (s && audio.current) audio.current.currentTime = Math.min(s.start + SEEK_EPSILON, s.end - 1) / RATE
  }

  const onCanvasClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const snap = current.current, a = audio.current
    if (!snap || !a) return
    const rect = e.currentTarget.getBoundingClientRect()
    const { zoom, pan } = live.current
    const span = snap.frames / zoom, start = pan * (snap.frames - span)
    const frame = start + ((e.clientX - rect.left) / rect.width) * span
    a.currentTime = clamp(frame, 0, snap.frames - 1) / RATE
  }

  // 倍速由页面持有（换源后 defaultPlaybackRate 会保留），这里只恢复位置与播放状态
  const restore = () => {
    const a = audio.current, snap = current.current
    if (!a || !snap) return
    const saved = anchor.current
    const s = snap.segments.find(s => s.id === saved.id)
    a.currentTime = s ? (s.start + clamp(saved.offset, 0, Math.max(0, s.end - s.start - 1))) / RATE : 0
    a.preservesPitch = true
    if (saved.playing) void a.play().catch(() => setError('请点击播放继续审听'))
  }

  return {
    audio, canvas, snapshot, progress, error,
    preview, setPreview,
    zoom, setZoom: applyZoom, pan, setPan,
    seek, onCanvasClick, restore,
    retry: () => setRetryCount(n => n + 1),
  }
}
