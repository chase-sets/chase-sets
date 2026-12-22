import type { ComponentProps, ReactNode } from "react";
import { Banner } from "../feedback/banner";
import { EmptyState } from "../feedback/empty-state";
import { LoadingSpinner } from "../feedback/loading";

/**
 * Shared route state contract for marketplace workflows.
 *
 * The workflow owns the message and recovery action. This component owns the
 * semantic state: loading is a polite status, errors are assertive alerts,
 * unavailable data is a warning, and empty results are a heading-led landmark.
 * Callers should not add a second live region or autofocus the state panel.
 */
export type MarketplaceStateKind = "loading" | "empty" | "error" | "unavailable";

export interface MarketplaceStateProps {
  kind: MarketplaceStateKind;
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  icon?: ComponentProps<typeof EmptyState>["icon"];
  heading?: boolean;
  className?: string;
}

/** Render the shared loading, empty, error, and unavailable states for marketplace routes. */
export function MarketplaceState({
  kind,
  title,
  description,
  actions,
  icon = "inbox",
  heading = true,
  className,
}: MarketplaceStateProps) {
  if (kind === "empty") {
    return (
      <div data-marketplace-state={kind} className={className}>
        <EmptyState title={title} description={description} actions={actions} icon={icon} heading={heading} />
      </div>
    );
  }

  if (kind === "loading") {
    return (
      <div data-marketplace-state={kind} className={className}>
        <LoadingSpinner label={String(title)} size="md" aria-busy="true" />
        {description ? <p className="mt-2 text-sm text-secondary">{description}</p> : null}
        {actions ? <div className="mt-3">{actions}</div> : null}
      </div>
    );
  }

  const banner = (
    <Banner
      data-marketplace-state={kind}
      tone={kind === "error" ? "danger" : "warning"}
      role={kind === "unavailable" ? "status" : undefined}
      aria-live={kind === "unavailable" ? "polite" : undefined}
      title={title}
      description={description}
      actions={actions}
    />
  );
  return className ? <div className={className}>{banner}</div> : banner;
}
