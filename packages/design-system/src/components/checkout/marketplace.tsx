import type { ReactNode } from "react";
import { Icon } from "../../icons";
import type { IconName } from "../../icons";
import { cx } from "../../utils/cx";
import { IconRow, Stack, surfaceSemanticToneClasses } from "../../primitives/layout";
import { ToneIcon } from "../../primitives/tone-icon";
import { Card } from "../data-display/card";
import { quietMoneyClass } from "./shared";
import type { CheckoutPrimitiveTone } from "./shared";

// Marketplace-specific checkout surfaces. Folded in from the former
// `components/commerce/checkout.tsx` module so the design system has a single
// canonical home for checkout behavior. Rebuilt on canonical primitives
// (cx, semantic tokens, DS Icon, DS Badge/Card) and the canonical tone
// vocabulary (`danger`, never `error`).

export interface PriceBreakdownProps {
  title?: ReactNode;
  description?: ReactNode;
  lines: Array<{ label: string; value: ReactNode; muted?: boolean }>;
  total: ReactNode;
  totalLabel?: ReactNode;
  /**
   * The single deferral statement for the surface (e.g. `Final total confirmed
   * at checkout`). Rendered once, beneath the total — never repeated per line.
   */
  totalCaption?: ReactNode;
  /**
   * When the total is not yet a charge-grade quote. Renders the total in the
   * canonical quiet style instead of the bold charge emphasis. `pending` is an
   * accepted alias.
   */
  deferred?: boolean;
  /** Alias for {@link PriceBreakdownProps.deferred}. */
  pending?: boolean;
  reassurance?: ReactNode;
}

/** Card that shows line by line how an amount adds up; `deferred` keeps the total quiet until it is final. */
export function PriceBreakdown({
  title,
  description,
  lines,
  total,
  totalLabel,
  totalCaption,
  deferred = false,
  pending = false,
  reassurance,
}: PriceBreakdownProps) {
  const isQuiet = deferred || pending;

  return (
    <Card elevation="tinted">
      {title || description ? (
        <Card.Header>
          {title ? <Card.Title>{title}</Card.Title> : null}
          {description ? <Card.Description>{description}</Card.Description> : null}
        </Card.Header>
      ) : null}
      <Card.Body>
        <Stack gap={2}>
          {lines.map((line) => (
            <div key={line.label} className="flex items-center justify-between gap-4 text-sm">
              <span className={cx(line.muted ? "text-tertiary" : "text-secondary")}>{line.label}</span>
              <span className="font-semibold tabular-nums text-foreground">{line.value}</span>
            </div>
          ))}
        </Stack>
        <div className="mt-4 grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] items-baseline gap-x-4 border-t border-border pt-4">
          {totalLabel ? <span className="min-w-0 font-semibold text-foreground">{totalLabel}</span> : null}
          <span
            className={cx(
              "min-w-0 max-w-full break-words text-right leading-tight tabular-nums",
              isQuiet ? cx("text-base", quietMoneyClass) : "text-xl font-bold text-foreground sm:text-2xl",
            )}
          >
            {total}
          </span>
          {totalCaption ? <p className="col-span-2 m-0 mt-1 text-xs leading-5 text-tertiary">{totalCaption}</p> : null}
        </div>
        {reassurance ? (
          <div className="mt-4 rounded-tokenMd bg-trust-soft p-3 text-sm font-medium text-trust">{reassurance}</div>
        ) : null}
      </Card.Body>
    </Card>
  );
}

export interface OrderProtectionModuleProps {
  title?: ReactNode;
  items: Array<{ title: ReactNode; description: ReactNode; icon?: IconName }>;
}

/** Card for the points of Order Protection, each with an icon, a title and a sentence. */
export function OrderProtectionModule({ title, items }: OrderProtectionModuleProps) {
  return (
    <Card elevation="tinted" data-card-emitter="order-protection">
      {title ? (
        <Card.Header>
          <Card.Title>
            <span className="flex items-center gap-2 text-trust">
              <Icon name="shield" size="md" tone="trust" aria-hidden="true" />
              {title}
            </span>
          </Card.Title>
        </Card.Header>
      ) : null}
      <Card.Body>
        <div className="grid grid-cols-[repeat(auto-fit,minmax(13rem,1fr))] gap-5 rounded-tokenMd border border-trust-soft bg-trust-soft p-4">
          {items.map((item) => (
            <IconRow
              key={String(item.title)}
              gap={3}
              icon={<Icon name={item.icon ?? "check"} size="md" tone="trust" />}
            >
              <div className="font-semibold text-foreground">{item.title}</div>
              <div className="text-sm leading-5 text-secondary">{item.description}</div>
            </IconRow>
          ))}
        </div>
      </Card.Body>
    </Card>
  );
}

// Marketplace notices reuse the canonical status-tint triple and override only
// the neutral case, which reads with a plain `border`/`text-tertiary` frame
// rather than the muted-border neutral surface tone.
const noticeToneClasses: Record<CheckoutPrimitiveTone, string> = {
  ...surfaceSemanticToneClasses,
  neutral: "border-border bg-surface-2 text-tertiary",
};

export interface MarketplaceNoticeProps {
  tone?: CheckoutPrimitiveTone;
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
}

const marketplaceNoticeIcons: Record<CheckoutPrimitiveTone, IconName> = {
  neutral: "help",
  info: "help",
  success: "checkCircle",
  warning: "warning",
  danger: "xCircle",
};

/**
 * Bordered message inside a marketplace form or page; it is not a live region, so wrap it in one
 * when it appears after an action.
 */
export function MarketplaceNotice({ tone = "info", title, description, action }: MarketplaceNoticeProps) {
  return (
    <div className={cx("flex gap-3 rounded-tokenMd border p-4", noticeToneClasses[tone])}>
      <ToneIcon name={marketplaceNoticeIcons[tone]} tone={tone} size="sm" />
      <div className="grid gap-2">
        <div className="font-semibold text-foreground">{title}</div>
        {description ? <div className="text-sm leading-5 text-secondary">{description}</div> : null}
        {action ? <div>{action}</div> : null}
      </div>
    </div>
  );
}
