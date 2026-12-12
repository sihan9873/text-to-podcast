import * as React from "react"
import { Slot } from "@radix-ui/react-slot"
import { cn } from "@/lib/utils"

export interface AppScrollAreaProps extends React.HTMLAttributes<HTMLDivElement> {
  /** Keep the child's semantic element and its existing ref (main, nav, ul, etc.). */
  asChild?: boolean
  orientation?: "vertical" | "horizontal" | "both"
  /** Reserve scrollbar space to avoid layout shifts when content grows. */
  stableGutter?: boolean
}

export const AppScrollArea = React.forwardRef<HTMLDivElement, AppScrollAreaProps>(
  ({ asChild = false, orientation = "vertical", stableGutter = false, className, style, ...props }, ref) => {
    const Component = asChild ? Slot : "div"
    return <Component
      ref={ref}
      data-slot="app-scroll-area"
      className={cn(
        "min-h-0 min-w-0 overscroll-contain focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        orientation === "vertical" && "overflow-y-auto",
        orientation === "horizontal" && "overflow-x-auto",
        orientation === "both" && "overflow-auto",
        className,
      )}
      style={{ ...(stableGutter ? { scrollbarGutter: "stable" } : {}), ...style }}
      {...props}
    />
  },
)
AppScrollArea.displayName = "AppScrollArea"
