import type { HTMLAttributes, ReactNode } from "react";
import { cx } from "../../utils/cx";
import { type BadgeTone, outlineToneClasses, softToneClasses, toneClasses } from "./shared";

export type BadgeVariant = "soft" | "solid" | "outline";

const variantToneClasses: Record<BadgeVariant, Record<BadgeTone, string>> = {
  soft: softToneClasses,
  solid: toneClasses,
  outline: outlineToneClasses,
};

export interface BadgeProps extends Omit<HTMLAttributes<HTMLSpanElement>, "className" | "style"> {
  children?: ReactNode;
  tone?: BadgeTone;
  variant?: BadgeVariant;
}

/** Short status or category label beside a title or value; it is text, never a control. */
export function Badge({ children, tone = "neutral", variant = "soft", ...rest }: BadgeProps) {
  return (
    <span
      {...rest}
      className={cx(
        "inline-flex items-center gap-1 rounded-tokenMd border px-2.5 py-1 text-xs font-semibold shadow-tokenSm",
        variantToneClasses[variant][tone],
      )}
    >
      {children}
    </span>
  );
}
