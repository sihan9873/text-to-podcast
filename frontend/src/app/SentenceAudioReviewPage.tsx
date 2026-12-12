// src/pages/SentenceAudioReviewPage.tsx
import * as React from "react"
import { useReviewTimeline, PALETTE } from "./useReviewTimeline"
import { StatusBadge } from "@/components/common/StatusBadge"
import { isAbort, InlineError, RoleToneContext, useRoleToneIndex, formatMs, AudioDetailSkeleton, ErrorBlock } from "./Audio"
import {
  ArrowLeft,
  PanelLeftClose,
  PanelLeftOpen,
  FileAudio,
  FileText,
  Loader2,
  RefreshCw,
  RotateCcw,
  ThumbsUp,
  CheckCircle2,
  LocateFixed,
  Play,
  Undo2,
  ZoomIn,
  ZoomOut,
  Maximize2,
} from "lucide-react"

import { cn } from "@/lib/utils"
import { AppButton } from "@/components/common/AppButton"
import { ReviewAudioPlayer } from "@/components/common/ReviewAudioPlayer"
import { AppMp3Player } from "@/components/common/AppMp3Player"
import { AppCard, AppCardContent } from "@/components/common/AppCard"
import { RoleAvatar, roleTone } from "@/components/common/RoleAvatar"

import { ApiError, newIdempotencyKey, audioApi, scriptsApi, pollTask } from "@/api"
import type {
  AudioSentencesResponse,
  AudioSentenceItem,
  AudioVersionDetail,
  CandidateItem,
  KeepOriginalResponse,
  UseCandidateCurrentResponse,
  TaskAccepted,
} from "@/api"

const EMPTY_SENTENCES: AudioSentenceItem[] = []
const RATES = [0.75, 1, 1.25, 1.5, 2]
type Timeline = ReturnType<typeof useReviewTimeline>

export interface SentenceAudioReviewPageProps {
  projectId: string
  scriptId: string
  versionId: string          // 从路由取，替代原 activeVersionId
  onNavigate: (href: string) => void
}

export default function SentenceAudioReviewPage({
  projectId,
  scriptId,
  versionId,
  onNavigate,
}: SentenceAudioReviewPageProps) {
  const [version, setVersion] = React.useState<AudioVersionDetail | null>(null)
  const [listCollapsed, setListCollapsed] = React.useState(false)
  const [scriptTitle, setScriptTitle] = React.useState("")
  const [sentences, setSentences] = React.useState<AudioSentencesResponse | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  // activeSentenceId：右侧面板正在审的句子；playingId：播放时钟当前所在的句子
  const [activeSentenceId, setActiveSentenceId] = React.useState<string | null>(null)
  const [playingId, setPlayingId] = React.useState<string | null>(null)
  const [follow, setFollow] = React.useState(true)
  const [rate, setRate] = React.useState(1)

  const followRef = React.useRef(follow)
  followRef.current = follow

  const sentenceList = sentences?.sentences ?? EMPTY_SENTENCES

  // 角色配色：按句段里首次出现顺序（无法拿到脚本 roles 顺序时）。memo 以免 context 每次渲染都变
  const toneMap = React.useMemo(() => {
    const m = new Map<string, number>()
    for (const s of sentenceList) if (!m.has(s.role.name)) m.set(s.role.name, m.size)
    return m
  }, [sentenceList])

  // 时钟跨句回调：始终更新 playingId；开启“跟随播放”时同步选中句
  const handleClock = React.useCallback((id: string) => {
    setPlayingId(id)
    if (followRef.current) setActiveSentenceId(id)
  }, [])

  const timeline = useReviewTimeline(sentenceList, handleClock, {
    toneOf: (s) => toneMap.get(s.role.name) ?? 0,
    selectedId: activeSentenceId,
  })
  const timelineRef = React.useRef(timeline)
  timelineRef.current = timeline

  // 稳定的选句回调（点击文稿 → 选中 + 音频定位）
  const handleSelect = React.useCallback((id: string) => {
    setActiveSentenceId(id)
    timelineRef.current.seek(id)
  }, [])

  const load = React.useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      // 版本详情用于拿到角色顺序（配色）与状态轮询
      const [d, s, script] = await Promise.all([
        audioApi.versionDetail(versionId),
        audioApi.sentences(versionId),
        scriptsApi.detail(scriptId),
      ])
      setVersion(d)
      setScriptTitle(script.title)
      setSentences(s)
      timelineRef.current.setPreview(null)
      setActiveSentenceId((cur) => cur ?? s.sentences[0]?.audio_sentence_id ?? null)
    } catch (e) {
      setError(e instanceof ApiError ? `${e.code}: ${e.message}` : "加载句段失败")
    } finally {
      setLoading(false)
    }
  }, [versionId, scriptId])

  React.useEffect(() => { void load() }, [load])

  // 版本仍在生成时轮询
  React.useEffect(() => {
    if (!version) return
    if (version.status !== "queued" && version.status !== "running") return
    const timer = setInterval(() => void load(), 2000)
    return () => clearInterval(timer)
  }, [version, load])

  // 倍速：音频换源（预演/采用后重建）会把 playbackRate 重置，需要重新应用
  const audioUrl = timeline.snapshot?.url
  React.useEffect(() => {
    const a = timeline.audio.current
    if (!a) return
    a.defaultPlaybackRate = rate
    a.playbackRate = rate
  }, [rate, audioUrl, timeline.audio])

  // Transport shortcuts: Space, arrows, Shift+arrows, Home/End, +/-.
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.metaKey || e.ctrlKey || e.altKey || e.repeat) return
      const t = e.target as HTMLElement | null
      if (t) {
        if (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT|AUDIO|VIDEO)$/.test(t.tagName) || t.closest('[role="slider"], [role="combobox"], [role="menu"], [role="tablist"], [role="dialog"]')) return
        // 空格在按钮/链接上有原生含义；句子列表里的按钮例外（点选后仍可空格播放）
        if (e.key === " " && /^(BUTTON|SUMMARY|A)$/.test(t.tagName) && !t.closest("[data-hotkeys]")) return
      }
      const a = timeline.audio.current
      if (e.key === " ") {
        if (!a) return
        e.preventDefault()
        if (a.paused) void a.play().catch(() => {})
        else a.pause()
      } else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        const direction = e.key === "ArrowRight" ? 1 : -1
        if (e.shiftKey) {
          const idx = sentenceList.findIndex((s) => s.audio_sentence_id === activeSentenceId)
          const next = sentenceList[Math.min(Math.max(idx + direction, 0), sentenceList.length - 1)]
          if (next) { e.preventDefault(); handleSelect(next.audio_sentence_id) }
        } else if (a && Number.isFinite(a.duration) && a.duration > 0) {
          e.preventDefault()
          a.currentTime = Math.min(a.duration, Math.max(0, a.currentTime + direction * 5))
        }
      } else if ((e.key === "Home" || e.key === "End") && !e.shiftKey) {
        if (a && Number.isFinite(a.duration) && a.duration > 0) {
          e.preventDefault()
          a.currentTime = e.key === "Home" ? 0 : a.duration
        }
      } else if (e.key === "-" || e.key === "+" || e.key === "=") {
        e.preventDefault()
        setRate((r) => RATES[Math.min(Math.max(RATES.indexOf(r) + (e.key === "-" ? -1 : 1), 0), RATES.length - 1)])
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [timeline.audio, sentenceList, activeSentenceId, handleSelect])

  if (loading && !sentences) return <AudioDetailSkeleton />

  if (error || !sentences || !version) {
    return (
      <ErrorBlock
        title="加载句段失败"
        message={error ?? "未知错误"}
        onBack={() => onNavigate(`/projects/${projectId}/scripts/${scriptId}/audio`)}
      />
    )
  }

  const activeSentence =
    sentences.sentences.find((s) => s.audio_sentence_id === activeSentenceId) ?? null
  const playingSentence =
    sentences.sentences.find((s) => s.audio_sentence_id === playingId) ?? null
  const previewSentence = timeline.preview
    ? sentences.sentences.find((s) => s.audio_sentence_id === timeline.preview!.id) ?? null
    : null

  return (
    <RoleToneContext.Provider value={toneMap}>
      {/* 任一 <audio> 开始播放时，暂停页面内其他所有 <audio>，避免多路声音叠在一起 */}
      <div
        className="mx-auto flex min-h-full w-full min-w-0 max-w-7xl flex-col space-y-4"
        onPlayCapture={(e) => {
          if (!(e.target instanceof HTMLAudioElement)) return
          e.currentTarget.querySelectorAll("audio").forEach((a) => {
            if (a !== e.target) a.pause()
          })
        }}
      >
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-3">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <AppButton variant="ghost" size="sm" aria-label="返回音频" title="返回音频" className="shrink-0 text-muted-foreground"
              onClick={() => onNavigate(`/projects/${projectId}/scripts/${scriptId}/audio?versionId=${encodeURIComponent(versionId)}`)}>
              <ArrowLeft />
            </AppButton>
            <div className="min-w-0">
              <h1 className="truncate text-lg font-semibold leading-tight tracking-tight" title={scriptTitle}>{scriptTitle}</h1>
              <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-muted-foreground">
                <span className="inline-flex items-center gap-1.5"><FileAudio className="size-3.5" />逐句试听</span>
                <StatusBadge status={version.status} />
                <span className="font-mono" title="音频版本">音频 V{version.version}</span>
              </div>
            </div>
          </div>
          <AppButton size="sm" variant="outline" onClick={() => onNavigate(`/projects/${projectId}/scripts/${scriptId}`)}>
            <FileText />脚本详情
          </AppButton>
        </header>

        <AppCard className="overflow-hidden">
          <div className={cn("grid min-w-0", !listCollapsed && "md:grid-cols-[minmax(240px,300px)_minmax(0,1fr)]")}>
            <aside
              id="review-sentence-sidebar"
              aria-label="逐句列表"
              hidden={listCollapsed}
              className="min-w-0 border-b border-border bg-secondary/10 md:border-b-0 md:border-r"
            >
              <SentenceList
                sentences={sentences}
                activeId={activeSentenceId}
                playingId={playingId}
                onSelect={handleSelect}
              />
            </aside>
            <div className="min-w-0">
              <ReviewDeck
                timeline={timeline}
                rate={rate}
                onRate={setRate}
                follow={follow}
                onFollow={setFollow}
                listCollapsed={listCollapsed}
                onToggleList={() => setListCollapsed((v) => !v)}
                playingSentence={playingSentence}
                roles={Array.from(toneMap)}
                previewSequence={previewSentence?.sequence ?? null}
              />
              <div className="border-t border-border">
                {activeSentence ? (
                  <SentencePanel
                    key={activeSentence.audio_sentence_id}
                    sentence={activeSentence}
                    revision={sentences.selection_revision}
                    previewingCandidateId={timeline.preview?.candidate.candidate_id ?? null}
                    onPreview={(candidate) =>
                      timeline.preview?.candidate.candidate_id === candidate.candidate_id
                        ? timeline.setPreview(null)
                        : timeline.setPreview({ id: activeSentence.audio_sentence_id, candidate })
                    }
                    onChanged={() => void load()}
                  />
                ) : (
                  <AppCardContent className="flex flex-col items-center gap-2 p-10 text-center text-sm text-muted-foreground">
                    <FileAudio className="size-6 text-muted-foreground/50" />
                    该音频版本没有可用的句段。
                  </AppCardContent>
                )}
              </div>
            </div>
          </div>
        </AppCard>
      </div>
    </RoleToneContext.Provider>
  )
}

// ============================================================
// Small parts
// ============================================================

function Kbd({ children }: { children: React.ReactNode }) {
  return (
    <kbd className="rounded border border-border bg-secondary/60 px-1.5 py-0.5 font-mono text-[10px] font-medium text-muted-foreground">
      {children}
    </kbd>
  )
}

/** 三根跳动的竖条：表示播放时钟当前停在这一句 */
function PlayingBars() {
  return (
    <span role="img" aria-label="播放位置" className="inline-flex h-2.5 shrink-0 items-end gap-[2px]">
      {[0, 1, 2].map((i) => (
        <span
          key={i}
          className="w-[2px] animate-pulse rounded-full bg-primary motion-reduce:animate-none"
          style={{ height: `${55 + i * 22}%`, animationDelay: `${i * 160}ms` }}
        />
      ))}
    </span>
  )
}

// ============================================================
// Review deck: waveform + transport (virtual timeline)
// ============================================================

function ReviewDeck({
  timeline,
  rate,
  onRate,
  follow,
  onFollow,
  listCollapsed,
  onToggleList,
  playingSentence,
  roles,
  previewSequence,
}: {
  timeline: Timeline
  rate: number
  onRate: (r: number) => void
  follow: boolean
  onFollow: (v: boolean) => void
  listCollapsed: boolean
  onToggleList: () => void
  playingSentence: AudioSentenceItem | null
  roles: [string, number][]
  previewSequence: number | null
}) {
  const toneIndexOf = useRoleToneIndex()
  const delta = timeline.snapshot?.delta ?? 0
  const loadingWave = !timeline.snapshot && !timeline.error
  const m = /(\d+)\s*\/\s*(\d+)/.exec(timeline.progress)
  const fraction = m && Number(m[2]) > 0 ? Number(m[1]) / Number(m[2]) : null
  const tone = playingSentence ? toneIndexOf(playingSentence.role.name) : 0

  return (
    <AppCardContent className="space-y-3 p-4 sm:p-5">
      {/* 顶栏：折叠列表 · 正在播放 · 跟随 */}
      <div className="flex items-center gap-3">
        <AppButton
          size="icon"
          variant="ghost"
          className="size-8 shrink-0 text-muted-foreground [&_svg]:size-4"
          aria-expanded={!listCollapsed}
          aria-controls="review-sentence-sidebar"
          aria-label={listCollapsed ? "展开逐句列表" : "收起逐句列表"}
          title={listCollapsed ? "展开逐句列表" : "收起逐句列表"}
          onClick={onToggleList}
        >
          {listCollapsed ? <PanelLeftOpen /> : <PanelLeftClose />}
        </AppButton>

        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          {playingSentence ? (
            <>
              <RoleAvatar name={playingSentence.role.name} toneIndex={tone} size="sm" />
              <div className="min-w-0">
                <p className="flex items-center gap-1.5 text-xs">
                  <span className="font-mono tabular-nums text-muted-foreground">#{playingSentence.sequence}</span>
                  <span className={cn("truncate font-semibold", roleTone(tone).text)}>{playingSentence.role.name}</span>
                </p>
                <p className="truncate text-xs text-muted-foreground" title={playingSentence.text}>{playingSentence.text}</p>
              </div>
            </>
          ) : (
            <p className="text-xs text-muted-foreground">点击波形或左侧句子开始审听</p>
          )}
        </div>

        <AppButton
          size="sm"
          variant={follow ? "outline" : "ghost"}
          aria-pressed={follow}
          title="播放时右侧面板与列表自动跟随当前句"
          className={cn("shrink-0", follow ? "border-primary/50 text-primary" : "text-muted-foreground")}
          onClick={() => onFollow(!follow)}
        >
          <LocateFixed />
          跟随播放
        </AppButton>
      </div>

      {timeline.error && (
        <InlineError>
          <span className="inline-flex flex-wrap items-center gap-2">
            {timeline.error}
            <AppButton size="sm" variant="outline" onClick={timeline.retry}>
              <RefreshCw />重试
            </AppButton>
          </span>
        </InlineError>
      )}
      {timeline.preview && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-xs text-amber-400"
        >
          <span>
            预演中：{previewSequence != null ? `第 ${previewSequence} 句` : "该句"}已替换为候选，整篇
            <span className="mx-1 rounded bg-amber-500/15 px-1.5 py-0.5 font-mono tabular-nums">
              {delta >= 0 ? "+" : "−"}{Math.abs(delta).toFixed(2)}s
            </span>
            （尚未采用）
          </span>
          <AppButton size="sm" variant="ghost" onClick={() => timeline.setPreview(null)}>
            <Undo2 />撤销预演
          </AppButton>
        </div>
      )}

      {/* 波形：深色“屏幕” */}
      <div className="relative overflow-hidden rounded-xl border border-border bg-[hsl(240_10%_5%)] shadow-[inset_0_2px_14px_rgba(0,0,0,0.6)]">
        <canvas
          ref={timeline.canvas}
          role="img"
          aria-label="音频波形，点击定位播放位置"
          className="block h-[148px] w-full cursor-crosshair"
          onClick={timeline.onCanvasClick}
        />
        {loadingWave && (
          <div role="status" className="absolute inset-0 flex flex-col items-center justify-center gap-2.5 bg-[hsl(240_10%_5%)]/80 backdrop-blur-[2px]">
            <span className="flex items-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin" />
              {timeline.progress || "准备中…"}
            </span>
            <div className="h-1 w-44 overflow-hidden rounded-full bg-secondary">
              <div
                className={cn("h-full rounded-full bg-primary transition-all", fraction === null && "w-1/3 animate-pulse")}
                style={fraction !== null ? { width: `${Math.round(fraction * 100)}%` } : undefined}
              />
            </div>
          </div>
        )}
      </div>

      {/* 角色图例（与波形同一套色板） */}
      {roles.length > 1 && (
        <ul className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground" aria-label="波形角色颜色">
          {roles.map(([name, idx]) => (
            <li key={name} className="inline-flex items-center gap-1.5">
              <span aria-hidden className="size-2 rounded-full" style={{ backgroundColor: PALETTE[idx % PALETTE.length] }} />
              {name}
            </li>
          ))}
        </ul>
      )}

      {/* 工具栏：缩放 · 平移 · 倍速 */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border border-border bg-secondary/20 px-3 py-2">
        <div className="flex items-center gap-1">
          <AppButton
            size="icon" variant="ghost" className="size-7 [&_svg]:size-3.5"
            aria-label="缩小" disabled={timeline.zoom <= 1}
            onClick={() => timeline.setZoom(timeline.zoom / 1.5)}
          ><ZoomOut /></AppButton>
          <input
            type="range" min="1" max="16" step="0.1" value={timeline.zoom}
            aria-label="缩放"
            onChange={(e) => timeline.setZoom(+e.target.value)}
            className="w-24 accent-[hsl(var(--primary))]"
            title="Ctrl/⌘ + 滚轮可围绕鼠标位置缩放"
          />
          <AppButton
            size="icon" variant="ghost" className="size-7 [&_svg]:size-3.5"
            aria-label="放大" disabled={timeline.zoom >= 16}
            onClick={() => timeline.setZoom(timeline.zoom * 1.5)}
          ><ZoomIn /></AppButton>
          <span className="w-10 text-right font-mono text-[11px] tabular-nums text-muted-foreground">{timeline.zoom.toFixed(1)}×</span>
          <AppButton
            size="icon" variant="ghost" className="size-7 [&_svg]:size-3.5"
            aria-label="适应全篇" title="适应全篇"
            disabled={timeline.zoom === 1 && timeline.pan === 0}
            onClick={() => { timeline.setZoom(1); timeline.setPan(0) }}
          ><Maximize2 /></AppButton>
        </div>

        {timeline.zoom > 1 && (
          <label className="flex items-center gap-2 text-[11px] text-muted-foreground">
            平移
            <input
              type="range" min="0" max="1" step="0.001" value={timeline.pan}
              onChange={(e) => timeline.setPan(+e.target.value)}
              className="w-28 accent-[hsl(var(--primary))]"
              title="放大后 Shift + 滚轮也可平移"
            />
          </label>
        )}

        <div role="group" aria-label="倍速" className="ml-auto inline-flex rounded-lg border border-border bg-secondary/40 p-0.5">
          {RATES.map((x) => (
            <button
              key={x}
              type="button"
              aria-pressed={rate === x}
              onClick={() => onRate(x)}
              className={cn(
                "h-7 min-w-10 rounded-md px-2 font-mono text-[11px] font-semibold tabular-nums transition-colors",
                "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                rate === x
                  ? "bg-primary/15 text-primary shadow-sm"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {x}x
            </button>
          ))}
        </div>
      </div>

      <ReviewAudioPlayer audioRef={timeline.audio} src={timeline.snapshot?.url} onLoadedMetadata={timeline.restore} />

      <p className="hidden flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-muted-foreground sm:flex">
        <span className="inline-flex items-center gap-1.5"><Kbd>空格</Kbd>播放 / 暂停</span>
        <span className="inline-flex items-center gap-1.5"><Kbd>←</Kbd><Kbd>→</Kbd>后退 / 前进 5 秒</span>
        <span className="inline-flex items-center gap-1.5"><Kbd>Shift</Kbd>+<Kbd>← / →</Kbd>上 / 下一句</span>
        <span className="inline-flex items-center gap-1.5"><Kbd>Home</Kbd><Kbd>End</Kbd>开头 / 结尾</span>
        <span className="inline-flex items-center gap-1.5"><Kbd>−</Kbd><Kbd>+</Kbd>调速</span>
        <span className="inline-flex items-center gap-1.5"><Kbd>Ctrl</Kbd>+ 滚轮缩放</span>
      </p>
    </AppCardContent>
  )
}

// ============================================================
// Sentence list (A-05)
// ============================================================

function SentenceList({
  sentences,
  activeId,
  playingId,
  onSelect,
}: {
  sentences: AudioSentencesResponse
  activeId: string | null
  playingId: string | null
  onSelect: (id: string) => void
}) {
  const toneIndexOf = useRoleToneIndex()
  const total = sentences.total_sentences
  const pct = total > 0 ? Math.round((sentences.completed_sentences / total) * 100) : 0
  const [jumpNumber, setJumpNumber] = React.useState("")
  const [revealKey, setRevealKey] = React.useState(0)
  const listRef = React.useRef<HTMLUListElement>(null)
  const lastRevealKey = React.useRef(0)
  const lastUserScroll = React.useRef(0)
  const onSelectRef = React.useRef(onSelect)
  onSelectRef.current = onSelect
  const jumpId = React.useId()
  const target = /^\d+$/.test(jumpNumber)
    ? sentences.sentences.find(sentence => sentence.sequence === Number(jumpNumber))
    : undefined
  const targetId = target?.audio_sentence_id

  // 输入句号后自动选中（只依赖 id，避免列表刷新或父组件重渲染时重复触发）
  React.useEffect(() => {
    if (!targetId) return
    const timer = window.setTimeout(() => {
      onSelectRef.current(targetId)
      setRevealKey(k => k + 1)
    }, 400)
    return () => window.clearTimeout(timer)
  }, [targetId])

  // 选中句不在可视区时滚动到中间。用户刚手动滚动过 3 秒内，播放跟随不抢滚动条
  React.useEffect(() => {
    const list = listRef.current
    if (!list || !activeId) return
    const forced = revealKey !== lastRevealKey.current
    lastRevealKey.current = revealKey
    if (!forced && Date.now() - lastUserScroll.current < 3000) return
    const item = list.querySelector<HTMLElement>(`[data-id="${CSS.escape(activeId)}"]`)
    if (!item) return
    const lr = list.getBoundingClientRect()
    const ir = item.getBoundingClientRect()
    if (ir.top >= lr.top && ir.bottom <= lr.bottom) return
    list.scrollTo({
      top: list.scrollTop + (ir.top - lr.top) - (list.clientHeight - item.clientHeight) / 2,
      behavior: "smooth",
    })
  }, [activeId, revealKey])

  const markUserScroll = () => { lastUserScroll.current = Date.now() }

  return (
    <div className="flex h-full flex-col">
      <div className="space-y-2.5 border-b border-border px-4 py-3">
        <div className="flex items-baseline justify-between gap-2">
          <h2 className="text-sm font-semibold">逐句</h2>
          <span className="text-[11px] tabular-nums text-muted-foreground">
            {sentences.completed_sentences}/{sentences.total_sentences} 完成
            {sentences.failed_sentences > 0 && (
              <span className="ml-1 text-destructive">
                · {sentences.failed_sentences} 失败
              </span>
            )}
          </span>
        </div>
        <div className="h-1 overflow-hidden rounded-full bg-secondary">
          <div
            className="h-full rounded-full bg-primary transition-all"
            style={{ width: `${pct}%` }}
          />
        </div>
        <div className="flex items-center gap-2">
          <label htmlFor={jumpId} className="shrink-0 text-xs text-muted-foreground">跳至</label>
          <input id={jumpId} type="text" inputMode="numeric" value={jumpNumber}
            onChange={event => setJumpNumber(event.target.value)}
            placeholder="句子序号"
            aria-invalid={!!jumpNumber && !target}
            aria-describedby={jumpId + "-status"}
            className="min-w-0 flex-1 rounded-md border border-input bg-card px-2 py-1.5 text-xs transition-colors placeholder:text-muted-foreground/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring aria-[invalid=true]:border-destructive/50"
          />
        </div>
        <p
          id={jumpId + "-status"}
          role="status"
          className={cn("text-[11px] text-muted-foreground", !jumpNumber && "sr-only")}
        >
          {jumpNumber ? (target ? `定位第 ${target.sequence} 句` : "没有这个序号的句子") : "输入序号后自动选中对应句子"}
        </p>
      </div>
      <ul
        ref={listRef}
        data-hotkeys
        onWheel={markUserScroll}
        onTouchMove={markUserScroll}
        onPointerDown={markUserScroll}
        className="max-h-72 flex-1 space-y-1 overflow-y-auto overscroll-contain p-2 md:max-h-[calc(100vh-17rem)] md:min-h-[26rem]"
      >
        {sentences.sentences.map((s) => {
          const active = s.audio_sentence_id === activeId
          const playing = s.audio_sentence_id === playingId
          const tone = toneIndexOf(s.role.name)
          return (
            <li key={s.audio_sentence_id} data-id={s.audio_sentence_id} data-sequence={s.sequence}>
              <button
                type="button"
                aria-current={active ? "true" : undefined}
                onClick={() => onSelect(s.audio_sentence_id)}
                className={cn(
                  "flex w-full items-start gap-2.5 rounded-lg border px-3 py-2.5 text-left transition-colors",
                  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  active
                    ? "border-primary/40 bg-primary/10 shadow-sm"
                    : playing
                      ? "border-primary/20 bg-primary/[0.04]"
                      : "border-transparent hover:bg-accent/40",
                )}
              >
                <RoleAvatar name={s.role.name} toneIndex={tone} size="sm" />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                    <span className="font-mono tabular-nums">#{s.sequence}</span>
                    <span className={cn("truncate font-medium", roleTone(tone).text)}>
                      {s.role.name}
                    </span>
                    {playing && <PlayingBars />}
                    {s.has_ready_candidates && (
                      <span className="inline-flex items-center gap-0.5 rounded-full bg-sky-500/15 px-1.5 py-0.5 text-[10px] font-medium text-sky-400">
                        <ThumbsUp className="size-2.5" />
                        候选
                      </span>
                    )}
                  </div>
                  <p className="mt-0.5 line-clamp-2 text-xs leading-relaxed">{s.text}</p>
                </div>
                {s.status !== "succeeded" && (
                  <div className="shrink-0 pt-0.5">
                    <StatusBadge status={s.status} />
                  </div>
                )}
              </button>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

// ============================================================
// Sentence detail panel: per-sentence listening (A-09) +
// regenerate candidate (A-06) + candidate list/decision (A-07/A-08)
// ============================================================

function SentencePanel({
  sentence,
  revision,
  previewingCandidateId,
  onChanged,
  onPreview,
}: {
  sentence: AudioSentenceItem
  revision: number
  previewingCandidateId: string | null
  onChanged: () => void
  onPreview: (candidate: CandidateItem) => void
}) {
  const [regenerating, setRegenerating] = React.useState(false)
  const [regenError, setRegenError] = React.useState<string | null>(null)
  const [candidates, setCandidates] = React.useState<CandidateItem[] | null>(null)
  const [loadingCandidates, setLoadingCandidates] = React.useState(false)
  const [candidateError, setCandidateError] = React.useState<string | null>(null)
  const [decidingId, setDecidingId] = React.useState<string | null>(null)
  const [decisionError, setDecisionError] = React.useState<string | null>(null)
  const operationBusy = React.useRef(false)

  const loadCandidates = React.useCallback(async () => {
    setLoadingCandidates(true)
    setCandidateError(null)
    try {
      const res = await audioApi.candidates(sentence.audio_sentence_id, {
        page: 1,
        page_size: 20,
      })
      setCandidates(res.items)
    } catch (e) {
      setCandidateError(e instanceof ApiError ? e.message : "加载候选失败")
    } finally {
      setLoadingCandidates(false)
    }
  }, [sentence.audio_sentence_id])

  React.useEffect(() => {
    void loadCandidates()
  }, [loadCandidates, revision])

  const handleRegenerate = async () => {
    if (operationBusy.current) return
    operationBusy.current = true
    setRegenerating(true)
    setRegenError(null)
    try {
      const accepted: TaskAccepted = await audioApi.regenerateSentence(
        sentence.audio_sentence_id,
        { expected_selection_revision: revision },
        newIdempotencyKey(),
      )
      const task = await pollTask(accepted.task_id)
      if (task.status === 'failed') throw new Error(task.error_message ?? '候选生成失败')
      await loadCandidates()
      onChanged()
    } catch (e) {
      if (isAbort(e)) return
      setRegenError(e instanceof ApiError ? `${e.code}: ${e.message}` : "重生成失败")
    } finally {
      operationBusy.current = false
      setRegenerating(false)
    }
  }

  const handleDecision = async (
    candidateId: string,
    choice: "use_candidate" | "keep_original",
  ) => {
    if (operationBusy.current) return
    operationBusy.current = true
    setDecidingId(candidateId)
    setDecisionError(null)
    try {
      const res = await audioApi.decide(
        candidateId,
        { choice, expected_selection_revision: revision },
        newIdempotencyKey(),
      )
      // 采用候选会产生合并任务 (202)；轮询直到完成
      const asAccepted = res as TaskAccepted
      if (asAccepted && typeof asAccepted.task_id === "string") {
        const task = await pollTask(asAccepted.task_id)
        if (task.status === 'failed') throw new Error(task.error_message ?? '采用候选失败，音频合并未完成')
      }
      // keep_original / 已采用幂等 (200) 直接结束
      void (res as KeepOriginalResponse | UseCandidateCurrentResponse)
      await loadCandidates()
      onChanged()
    } catch (e) {
      if (isAbort(e)) return
      setDecisionError(e instanceof Error ? e.message : "操作失败")
      if (e instanceof ApiError && e.status === 409) { await loadCandidates(); onChanged() }
    } finally {
      operationBusy.current = false
      setDecidingId(null)
    }
  }

  return (
    <AppCardContent className="space-y-6 p-4 sm:p-6">
      {/* 候选 */}
      <section className="space-y-3" aria-label="候选片段">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">
            候选片段
            {candidates && <span className="ml-1.5 font-normal tabular-nums text-muted-foreground">{candidates.length}</span>}
          </h3>
          <div className="flex flex-wrap gap-2">
            <AppButton
              size="sm"
              variant="ghost"
              onClick={() => void loadCandidates()}
              disabled={loadingCandidates}
            >
              {loadingCandidates ? <Loader2 className="animate-spin" /> : <RefreshCw />}
              刷新
            </AppButton>
            <AppButton
              size="sm"
              variant="outline"
              onClick={handleRegenerate}
              disabled={regenerating || decidingId !== null}
            >
              {regenerating ? <Loader2 className="animate-spin" /> : <RotateCcw />}
              重新生成此句候选
            </AppButton>
          </div>
        </div>

        {regenError && <InlineError>{regenError}</InlineError>}
        {candidateError && <InlineError>{candidateError}</InlineError>}
        {decisionError && <InlineError>{decisionError}</InlineError>}

        {loadingCandidates && !candidates && (
          <div role="status" aria-label="正在加载候选" className="space-y-2.5">
            {[0, 1].map((i) => (
              <div key={i} className="h-24 animate-pulse rounded-xl border border-border bg-secondary/20" />
            ))}
          </div>
        )}

        {candidates && candidates.length > 0 && (
          <div className="space-y-2.5">
            {candidates.map((c) => (
              <CandidateRow
                key={c.candidate_id}
                candidate={c}
                baseDurationMs={sentence.duration_ms}
                previewing={previewingCandidateId === c.candidate_id}
                deciding={decidingId === c.candidate_id}
                disabled={regenerating || decidingId !== null}
                onPreview={() => onPreview(c)}
                onDecision={(choice) => handleDecision(c.candidate_id, choice)}
              />
            ))}
          </div>
        )}

        {candidates && candidates.length === 0 && (
          <div className="flex flex-col items-center gap-1.5 rounded-xl border border-dashed border-border px-4 py-8 text-center">
            <RotateCcw className="size-5 text-muted-foreground/50" />
            <p className="text-sm text-muted-foreground">还没有候选</p>
            <p className="text-xs text-muted-foreground/80">点击“重新生成此句候选”，生成后可先预演整篇效果再决定是否采用。</p>
          </div>
        )}
      </section>
    </AppCardContent>
  )
}

// ============================================================
// Candidate row
// ============================================================

function CandidateRow({
  candidate,
  baseDurationMs,
  previewing,
  deciding,
  disabled,
  onDecision,
  onPreview,
}: {
  candidate: CandidateItem
  baseDurationMs: number | null
  previewing: boolean
  onPreview: () => void
  deciding: boolean
  disabled: boolean
  onDecision: (choice: "use_candidate" | "keep_original") => void
}) {
  const actionable =
    candidate.status === "ready" && !candidate.is_stale && !candidate.is_current
  const previewable =
    !!candidate.play_url && candidate.status === "ready" && !candidate.is_stale && !candidate.is_current
  // 相对当前片段的时长变化：采用后后续句子整体平移的量
  const deltaMs =
    candidate.duration_ms != null && baseDurationMs != null
      ? candidate.duration_ms - baseDurationMs
      : null

  return (
    <div
      className={cn(
        "rounded-xl border px-4 py-3 text-sm transition-colors",
        previewing
          ? "border-amber-500/40 bg-amber-500/5"
          : candidate.is_current
            ? "border-emerald-500/30 bg-emerald-500/5"
            : "border-border bg-card",
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <StatusBadge status={candidate.status} />
          {candidate.is_current && (
            <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-400">
              当前使用
            </span>
          )}
          {candidate.is_stale && (
            <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-400">
              基准已变化
            </span>
          )}
          {candidate.duration_ms != null && (
            <span className="font-mono tabular-nums text-muted-foreground">
              {formatMs(candidate.duration_ms)}
            </span>
          )}
          {deltaMs != null && Math.abs(deltaMs) >= 50 && (
            <span
              className="rounded-full bg-secondary/70 px-2 py-0.5 font-mono text-[11px] tabular-nums text-muted-foreground"
              title="相对当前片段的时长变化，采用后其后的句子会整体平移这么多"
            >
              {deltaMs > 0 ? "+" : "−"}{(Math.abs(deltaMs) / 1000).toFixed(2)}s
            </span>
          )}
        </div>
        <span className="text-[11px] tabular-nums text-muted-foreground">
          {new Date(candidate.created_at).toLocaleString("zh-CN")}
        </span>
      </div>

      {candidate.play_url ? (
        <AppMp3Player
          tracks={[{ src: candidate.play_url, title: "候选片段试听" }]}
          variant="compact"
          className="mt-3"
        />
      ) : (
        <p className="mt-2 text-xs text-muted-foreground">候选尚未生成可播放片段</p>
      )}

      {(previewable || previewing || actionable) && (
        <div className="mt-3 flex flex-wrap gap-2">
          {(previewable || previewing) && (
            <AppButton
              size="sm"
              variant={previewing ? "primary" : "outline"}
              aria-pressed={previewing}
              onClick={onPreview}
              disabled={disabled}
            >
              {previewing ? <Undo2 /> : <Play />}
              {previewing ? "撤销整篇预演" : "整篇预演"}
            </AppButton>
          )}
          {actionable && (
            <>
              <AppButton size="sm" onClick={() => onDecision("use_candidate")} disabled={disabled}>
                {deciding ? <Loader2 className="animate-spin" /> : <CheckCircle2 />}
                {deciding ? '正在处理…' : '采用此候选'}
              </AppButton>
              <AppButton
                size="sm"
                variant="ghost"
                onClick={() => onDecision("keep_original")}
                disabled={disabled}
              >
                保留原片段
              </AppButton>
            </>
          )}
        </div>
      )}
    </div>
  )
}



