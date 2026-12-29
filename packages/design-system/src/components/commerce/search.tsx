import type { ReactNode } from "react";
import { LinkButton } from "../actions";
import { MarketplaceEmptyState } from "./panels";

export interface NoResultsRecoveryProps {
  title: ReactNode;
  description: ReactNode;
  recommendations?: ReadonlyArray<{
    href: string;
    id: string;
    label: ReactNode;
  }>;
  savedSearchAction?: ReactNode;
  resetAction?: ReactNode;
  trustCue?: ReactNode;
}

/** Search without matches, with ways to reset it and suggested links. */
export function NoResultsRecovery({
  title,
  description,
  recommendations = [],
  savedSearchAction,
  resetAction,
  trustCue,
}: NoResultsRecoveryProps) {
  return (
    <MarketplaceEmptyState
      title={title}
      description={description}
      recommendationActions={
        recommendations.length
          ? recommendations.map((recommendation) => (
              <LinkButton key={recommendation.id} href={recommendation.href} tone="ghost" size="sm">
                {recommendation.label}
              </LinkButton>
            ))
          : undefined
      }
      trustCue={trustCue}
      recoveryActions={
        <>
          {resetAction}
          {savedSearchAction}
        </>
      }
    />
  );
}
