import type { ReactNode } from "react";
import { AnimatePresence, motion } from "motion/react";
import { useChaseMotion } from "../theme/provider";
import type { MotionPreset, ViewTransitionPreset } from "./config";

export interface RevealProps {
  preset?: MotionPreset;
  delayMs?: number;
  layout?: boolean;
  children: ReactNode;
}

export function Reveal({ preset = "fade", delayMs = 0, layout = false, children }: RevealProps) {
  const motionSettings = useChaseMotion();
  const definition = motionSettings.presets[preset];

  return (
    <motion.div
      layout={layout}
      initial={definition.initial}
      animate={definition.animate}
      exit={definition.exit}
      transition={{
        ...definition.transition,
        delay: motionSettings.reducedMotion ? 0 : delayMs / 1000,
      }}
    >
      {children}
    </motion.div>
  );
}

export interface ViewTransitionProps {
  transitionKey: string;
  preset?: ViewTransitionPreset;
  mode?: "wait" | "sync";
  children: ReactNode;
}

export function ViewTransition({ transitionKey, preset = "page", mode = "wait", children }: ViewTransitionProps) {
  const motionSettings = useChaseMotion();
  const definition = motionSettings.viewPresets[preset];

  return (
    <AnimatePresence initial={false} mode={mode}>
      <motion.div
        key={transitionKey}
        initial={definition.initial}
        animate={definition.animate}
        exit={definition.exit}
        transition={definition.transition}
      >
        {children}
      </motion.div>
    </AnimatePresence>
  );
}

export interface PageTransitionProps {
  transitionKey: string;
  children: ReactNode;
  className?: string;
}

/** A route-level motion boundary. Scroll restoration stays in useNavigationScroll. */
export function PageTransition({ transitionKey, children, className }: PageTransitionProps) {
  const motionSettings = useChaseMotion();
  const definition = motionSettings.viewPresets.page;

  return (
    <AnimatePresence initial={false} mode="wait">
      <motion.div
        key={transitionKey}
        data-ui-transition-state="entering"
        className={className}
        initial={definition.initial}
        animate={definition.animate}
        exit={definition.exit}
        transition={definition.transition}
      >
        {children}
      </motion.div>
    </AnimatePresence>
  );
}
