import type { ReactNode } from "react";
import { useLocation, useNavigationType } from "react-router";
import { useNavigationScroll, type ScrollRestorationMode } from "./navigation";
import { PageTransition } from "./primitives";

export interface RouterMotionBoundaryProps {
  children: ReactNode;
  /** Leave the route viewport at the top, restore it, or let the host own it. */
  scrollMode?: ScrollRestorationMode;
  /** Frames to allow the route layout to settle before applying history scroll. */
  settleFrames?: number;
  className?: string;
}

/**
 * The single React Router integration point for route motion and scroll ownership.
 * Mount it once inside the application shell, not around individual panels or lists.
 */
export function RouterMotionBoundary({
  children,
  scrollMode = "restore",
  settleFrames,
  className,
}: RouterMotionBoundaryProps) {
  const location = useLocation();
  const navigationType = useNavigationType();
  const routeNavigationType = navigationType === "PUSH" ? "push" : navigationType === "REPLACE" ? "replace" : "pop";

  useNavigationScroll({
    locationKey: location.key,
    navigationType: routeNavigationType,
    mode: scrollMode,
    settleFrames,
  });

  return (
    <PageTransition transitionKey={location.key} className={className}>
      {children}
    </PageTransition>
  );
}
