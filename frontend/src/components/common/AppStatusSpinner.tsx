import * as React from "react"
import { cn } from "@/lib/utils"

export type SpinnerStatus = "idle" | "loading" | "success" | "error"

export interface AppStatusSpinnerProps {
  /** idle = 不显示；loading = 转圈；success / error = 变成 ✓ / ✗，停留 hideDelay 后淡出消失 */
  status: SpinnerStatus
  /** 像素大小，默认 24 */
  size?: number
  /** 无障碍文字 + 可选的右侧文字提示 */
  label?: string
  /** 结果图标停留多久后开始淡出（ms），默认 1000 */
  hideDelay?: number
  /** 淡出完成、组件已消失时回调（可用来把 status 重置回 idle） */
  onDone?: () => void
  className?: string
}

const FADE_MS = 300

/** 描边绘制动画：pathLength=1，dashoffset 从 1 过渡到 0 */
function Stroke({
  d,
  drawn,
  delay = 0,
  duration = 350,
}: {
  d: string
  drawn: boolean
  delay?: number
  duration?: number
}) {
  return (
    <path
      d={d}
      pathLength={1}
      fill="none"
      stroke="currentColor"
      strokeWidth={2.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{
        strokeDasharray: 1,
        strokeDashoffset: drawn ? 0 : 1,
        transition: `stroke-dashoffset ${duration}ms ease-out ${delay}ms`,
      }}
    />
  )
}

function ResultMark({ kind, size }: { kind: "success" | "error"; size: number }) {
  const [drawn, setDrawn] = React.useState(false)
  React.useEffect(() => {
    // 下一帧再触发，保证 CSS transition 能播放
    const id = requestAnimationFrame(() => setDrawn(true))
    return () => cancelAnimationFrame(id)
  }, [])

  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      aria-hidden="true"
      className={kind === "success" ? "text-emerald-500" : "text-red-500"}
    >
      {/* 圆环 */}
      <Stroke d="M12 3a9 9 0 1 1 0 18a9 9 0 1 1 0-18" drawn={drawn} duration={400} />
      {kind === "success" ? (
        <Stroke d="M7.5 12.5l3 3l6-6.5" drawn={drawn} delay={300} duration={300} />
      ) : (
        <>
          <Stroke d="M8.5 8.5l7 7" drawn={drawn} delay={300} duration={200} />
          <Stroke d="M15.5 8.5l-7 7" drawn={drawn} delay={450} duration={200} />
        </>
      )}
    </svg>
  )
}

function LoadingRing({ size }: { size: number }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      aria-hidden="true"
      className="animate-spin text-primary"
    >
      <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeWidth="2.5" opacity="0.2" />
      <circle
        cx="12"
        cy="12"
        r="9"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.5"
        strokeLinecap="round"
        pathLength={100}
        strokeDasharray="28 100"
      />
    </svg>
  )
}

export function AppStatusSpinner({
  status,
  size = 24,
  label,
  hideDelay = 1000,
  onDone,
  className,
}: AppStatusSpinnerProps) {
  const [mounted, setMounted] = React.useState(status !== "idle")
  const [leaving, setLeaving] = React.useState(false)

  const onDoneRef = React.useRef(onDone)
  React.useEffect(() => {
    onDoneRef.current = onDone
  })

  React.useEffect(() => {
    if (status === "idle") {
      setMounted(false)
      setLeaving(false)
      return
    }
    setMounted(true)
    setLeaving(false)
    if (status === "loading") return

    const fade = setTimeout(() => setLeaving(true), hideDelay)
    const done = setTimeout(() => {
      setMounted(false)
      setLeaving(false)
      onDoneRef.current?.()
    }, hideDelay + FADE_MS)
    return () => {
      clearTimeout(fade)
      clearTimeout(done)
    }
  }, [status, hideDelay])

  if (!mounted || status === "idle") return null

  const text =
    label ?? (status === "loading" ? "Loading" : status === "success" ? "Success" : "Failed")

  return (
    <span
      role="status"
      aria-label={text}
      className={cn(
        "inline-flex items-center gap-2 text-sm transition-all ease-out",
        leaving ? "scale-90 opacity-0" : "scale-100 opacity-100",
        className,
      )}
      style={{ transitionDuration: `${FADE_MS}ms` }}
    >
      {status === "loading" ? (
        <LoadingRing size={size} />
      ) : (
        // key 保证 success/error 切换时重新播放绘制动画
        <ResultMark key={status} kind={status} size={size} />
      )}
      {label && <span className="text-muted-foreground">{label}</span>}
    </span>
  )
}

/**
 * 配套 hook：把一个 Promise 包起来，自动 loading → success / error → 消失。
 *
 *   const { spinnerProps, run } = useStatusSpinner()
 *   <AppStatusSpinner {...spinnerProps} />
 *   <button onClick={() => run(() => api.save(data))}>保存</button>
 */
export function useStatusSpinner() {
  const [status, setStatus] = React.useState<SpinnerStatus>("idle")

  const run = React.useCallback(async <T,>(task: Promise<T> | (() => Promise<T>)) => {
    setStatus("loading")
    try {
      const result = await (typeof task === "function" ? task() : task)
      setStatus("success")
      return result
    } catch (err) {
      setStatus("error")
      throw err
    }
  }, [])

  const reset = React.useCallback(() => setStatus("idle"), [])

  return { status, run, reset, spinnerProps: { status, onDone: reset } }
}

export default AppStatusSpinner
