import type { HTMLAttributes } from "react";
import { cx } from "../../utils/cx";

export interface LoadingSpinnerProps extends Omit<HTMLAttributes<HTMLDivElement>, "className" | "style"> {
  label?: string;
  size?: "sm" | "md" | "lg";
}

/** Spinner with a visible label, announced politely. */
export function LoadingSpinner({ label = "Loading", size = "md", ...rest }: LoadingSpinnerProps) {
  const sizeClass = size === "sm" ? "h-4 w-4" : size === "lg" ? "h-8 w-8" : "h-6 w-6";

  return (
    <div {...rest} className="inline-flex items-center gap-2 text-secondary" role="status" aria-live="polite">
      <span
        aria-hidden="true"
        className={cx("inline-flex animate-spin rounded-tokenFull border-2 border-muted border-t-accent", sizeClass)}
      />
      <span className="text-sm">{label}</span>
    </div>
  );
}

export interface SkeletonProps extends Omit<HTMLAttributes<HTMLDivElement>, "className" | "style"> {
  height?: "sm" | "md" | "lg";
}

/** Pulsing placeholder for content that is loading; assistive technology skips it, so announce the wait separately. */
export function Skeleton({ height = "md", ...rest }: SkeletonProps) {
  const heightClass = height === "sm" ? "h-4" : height === "lg" ? "h-24" : "h-12";

  return (
    <div {...rest} aria-hidden="true" className={cx("w-full animate-pulse rounded-tokenMd bg-muted", heightClass)} />
  );
}
