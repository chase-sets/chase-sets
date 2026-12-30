import { surfaceSemanticToneClasses } from "../../primitives/layout";
export type StatusTone = "success" | "warning" | "error" | "info" | "neutral";

// Status tints reuse the canonical `Surface` semantic tone triple. This context
// names the negative tone `error`, so it aliases the `danger` triple, and uses a
// plain `border`/`text-tertiary` frame for the neutral case.
export const statusClasses: Record<StatusTone, string> = {
  success: surfaceSemanticToneClasses.success,
  warning: surfaceSemanticToneClasses.warning,
  error: surfaceSemanticToneClasses.danger,
  info: surfaceSemanticToneClasses.info,
  neutral: "border-border bg-surface-2 text-tertiary",
};
