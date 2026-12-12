import * as React from "react"
import { Check } from "lucide-react"
import { cn } from "@/lib/utils"

export interface AppStep {
  label: string
  description?: string
}

export interface AppStepperProps {
  steps: AppStep[]
  /** 当前所在步骤（从 0 开始）。等于 steps.length 表示全部完成。 */
  current: number
  /** 传入后，已完成的步骤可点击（用于回退） */
  onStepClick?: (index: number) => void
  className?: string
}

const LINE_MS = 400
const DOT_MS = 250

export function AppStepper({ steps, current, onStepClick, className }: AppStepperProps) {
  // 记录上一次的 current，用来判断前进还是后退，从而决定动画先后顺序
  const prevRef = React.useRef(current)
  const forward = current >= prevRef.current
  React.useEffect(() => {
    prevRef.current = current
  }, [current])

  return (
    <ol className={cn("flex w-full", className)}>
      {steps.map((step, i) => {
        const done = current > i
        const active = current === i
        const isLast = i === steps.length - 1
        const clickable = !!onStepClick && done

        const dot = (
          <span
            className={cn(
              "relative z-10 flex size-9 items-center justify-center rounded-full border-2 font-mono text-sm font-semibold",
              "transition-[background-color,border-color,color,box-shadow,transform]",
              done && "border-primary bg-primary text-primary-foreground",
              active &&
                "scale-110 border-primary bg-card text-primary shadow-[0_0_0_4px_hsl(var(--primary)/0.15),0_0_14px_hsl(var(--primary)/0.35)]",
              !done && !active && "border-border bg-card text-muted-foreground",
            )}
            style={{
              transitionDuration: `${DOT_MS}ms`,
              // 前进：先等连接线填满再点亮；后退：立刻响应
              transitionDelay: forward && (done || active) && i > 0 ? `${LINE_MS - 100}ms` : "0ms",
            }}
          >
            {done ? <Check className="size-4 animate-in zoom-in-50 duration-300" strokeWidth={3} /> : i + 1}
          </span>
        )

        return (
          <li
            key={i}
            className="relative flex flex-1 flex-col items-center text-center"
            aria-current={active ? "step" : undefined}
          >
            {/* 连接到下一步的进度线：从本圆心到下一圆心 */}
            {!isLast && (
              <span
                aria-hidden="true"
                className="absolute left-1/2 top-[18px] h-0.5 w-full -translate-y-1/2 overflow-hidden rounded-full bg-border"
              >
                <span
                  className="block h-full origin-left rounded-full bg-primary shadow-[0_0_8px_hsl(var(--primary)/0.6)] transition-transform ease-out"
                  style={{
                    transform: `scaleX(${done ? 1 : 0})`,
                    transitionDuration: `${LINE_MS}ms`,
                    // 后退时稍等圆点先变化
                    transitionDelay: forward ? "0ms" : `${DOT_MS / 2}ms`,
                  }}
                />
              </span>
            )}

            {clickable ? (
              <button
                type="button"
                onClick={() => onStepClick(i)}
                aria-label={`Go back to step ${i + 1}: ${step.label}`}
                className="rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
              >
                {dot}
              </button>
            ) : (
              dot
            )}

            <span
              className={cn(
                "mt-2 text-sm font-medium transition-colors duration-300",
                done || active ? "text-foreground" : "text-muted-foreground",
              )}
            >
              {step.label}
            </span>
            {step.description && (
              <span className="mt-0.5 px-2 text-xs text-muted-foreground">{step.description}</span>
            )}
          </li>
        )
      })}
    </ol>
  )
}

export default AppStepper
