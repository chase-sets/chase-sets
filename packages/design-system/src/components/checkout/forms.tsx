import type { HTMLAttributes, ReactNode } from "react";
import { Stack } from "../../primitives/layout";

export interface CheckoutFormSectionProps extends Omit<HTMLAttributes<HTMLElement>, "className" | "style" | "title"> {
  title: ReactNode;
  description?: ReactNode;
  badge?: ReactNode;
  children: ReactNode;
}

/** Titled part of a checkout form, with an optional description and badge above its fields. */
export function CheckoutFormSection({ title, description, badge, children, ...rest }: CheckoutFormSectionProps) {
  return (
    <Stack {...rest} element="section" gap={3}>
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="m-0 text-xl font-semibold leading-7 text-foreground">{title}</h2>
          {description ? <p className="m-0 mt-1 text-sm leading-5 text-secondary">{description}</p> : null}
        </div>
        {badge}
      </div>
      <Stack gap={3}>{children}</Stack>
    </Stack>
  );
}
