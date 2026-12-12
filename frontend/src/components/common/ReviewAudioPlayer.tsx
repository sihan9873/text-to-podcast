import * as React from "react"
import { Pause, Play, Volume2, VolumeX } from "lucide-react"
import { AppButton } from "./AppButton"
import { SegmentedSlider } from "./AppMp3Player"

const clock = (seconds: number) => {
  const n = Math.floor(Number.isFinite(seconds) ? seconds : 0)
  return `${Math.floor(n / 60).toString().padStart(2, '0')}:${(n % 60).toString().padStart(2, '0')}`
}

/** Transport UI for an externally owned audio element; the review clock keeps ownership. */
export function ReviewAudioPlayer({ audioRef, src, onLoadedMetadata }: {
  audioRef: React.RefObject<HTMLAudioElement | null>
  src?: string
  onLoadedMetadata: () => void
}) {
  const [state, setState] = React.useState({ playing: false, current: 0, duration: 0, volume: 1, muted: false, buffering: false, failed: false })
  const [message, setMessage] = React.useState('')
  const sync = () => {
    const a = audioRef.current
    if (a) setState({ playing: !a.paused, current: a.currentTime, duration: Number.isFinite(a.duration) ? a.duration : 0, volume: a.volume, muted: a.muted, buffering: !a.paused && a.readyState < 3, failed: !!a.error })
  }
  const toggle = async () => {
    const a = audioRef.current
    if (!a) return
    setMessage('')
    if (!a.paused) a.pause()
    else try { await a.play() } catch { setMessage('播放失败，请重试') }
  }
  return <section aria-label="???????" className="flex items-center gap-2 rounded-xl border border-border bg-gradient-to-b from-secondary/40 to-card px-3 py-2.5 shadow-md shadow-black/20">
    <AppButton size="icon" variant="primary" className="size-10 shrink-0 rounded-full [&_svg]:size-4" aria-label={state.playing ? '暂停' : '播放'} disabled={!src || state.failed} onClick={() => void toggle()}>{state.playing ? <Pause /> : <Play className="translate-x-px" />}</AppButton>
    <div className="ml-1 min-w-0 flex-1">
      <div className="flex items-baseline justify-between gap-3">
        <p role={message || state.failed ? 'alert' : undefined} className={message || state.failed ? 'min-w-0 flex-1 truncate font-mono text-xs text-destructive' : 'min-w-0 flex-1 truncate font-mono text-xs text-primary [text-shadow:0_0_8px_hsl(var(--primary)/0.5)]'}>{message || (state.failed ? '音频加载失败，请重试' : '整篇审听 · 文稿同步')}</p>
        <span className="shrink-0 font-mono text-[11px] tabular-nums tracking-wider text-primary/70">{clock(state.current)}<span className="text-primary/30"> / </span>{clock(state.duration)}</span>
      </div>
      <SegmentedSlider className="mt-1.5 h-2.5" cells={40} value={Math.min(state.current, state.duration)} max={state.duration || 1} step={0.01} disabled={!src || !state.duration || state.failed} label="播放进度" valueText={clock(state.current) + ' / ' + clock(state.duration)} onChange={v => { if (audioRef.current) { audioRef.current.currentTime = v; sync() } }} />
    </div>
    <AppButton size="icon" variant="ghost" className="size-8 shrink-0 text-muted-foreground [&_svg]:size-4" aria-label={state.muted ? '取消静音' : '静音'} aria-pressed={state.muted} onClick={() => { if (audioRef.current) audioRef.current.muted = !state.muted }}>{state.muted || !state.volume ? <VolumeX /> : <Volume2 />}</AppButton>
    <audio ref={audioRef} src={src} preload="metadata" onLoadedMetadata={() => { onLoadedMetadata(); sync() }} onTimeUpdate={sync} onPlay={sync} onPause={sync} onEnded={sync} onVolumeChange={sync} onWaiting={sync} onPlaying={sync} onError={sync} onEmptied={sync} onDurationChange={sync} />
  </section>
}

