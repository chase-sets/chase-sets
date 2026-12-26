import type { ReactNode } from "react";
import { Icon } from "../../icons";
import { Center, Cluster, Stack } from "../../primitives/layout";

export interface MarketplaceEmptyStateProps {
  title: ReactNode;
  /** Leave out when the title says it all; never repeat the title. */
  description?: ReactNode;
  recoveryActions?: ReactNode;
  recommendationActions?: ReactNode;
  trustCue?: ReactNode;
}

/** Empty marketplace list with ways to recover and links worth trying instead. */
export function MarketplaceEmptyState({
  title,
  description,
  recoveryActions,
  recommendationActions,
  trustCue,
}: MarketplaceEmptyStateProps) {
  return (
    <section className="grid gap-4 rounded-tokenLg border border-dashed border-[var(--border-strong)] bg-surface p-6 text-center">
      <Center axis="horizontal">
        <Icon name="inbox" size="lg" tone="tertiary" aria-hidden="true" />
      </Center>
      <Stack gap={2}>
        <h2 className="m-0 text-xl font-bold text-foreground">{title}</h2>
        {description ? (
          <div className="m-0 mx-auto max-w-xl text-sm leading-6 text-secondary">{description}</div>
        ) : null}
      </Stack>
      {trustCue ? <div className="mx-auto w-full max-w-2xl text-left">{trustCue}</div> : null}
      {recommendationActions ? (
        <Cluster justify="center" gap={2}>
          {recommendationActions}
        </Cluster>
      ) : null}
      {recoveryActions ? (
        <Cluster justify="center" gap={2}>
          {recoveryActions}
        </Cluster>
      ) : null}
    </section>
  );
}
