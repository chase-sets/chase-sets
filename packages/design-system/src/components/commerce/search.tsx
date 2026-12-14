import type { ReactNode } from "react";
import { Icon } from "../../icons";
import { Grid, Inline } from "../../primitives/layout";
import { Button, LinkButton } from "../actions";
import { SearchInput } from "../forms";
import { Card } from "../data-display/card";
import { MarketplaceEmptyState } from "./panels";

export interface SearchFilterPanelProps {
  searchLabel: string;
  filterLabel: string;
  clearLabel?: string;
  popularLabel?: ReactNode;
  placeholder?: string;
  resultCount?: ReactNode;
  appliedFilters?: string[];
  popularSearches?: string[];
  actions?: ReactNode;
}

export function SearchFilterPanel({
  searchLabel,
  filterLabel,
  clearLabel,
  popularLabel,
  placeholder,
  resultCount,
  appliedFilters = [],
  popularSearches = [],
  actions,
}: SearchFilterPanelProps) {
  return (
    <Card elevation="tinted">
      <Card.Body>
        <Grid templateColumns="1fr auto" stackUntil="lg" gap={3}>
          <SearchInput label={searchLabel} hideLabel placeholder={placeholder} />
          <Inline gap={2}>
            <Button tone="secondary" leadingIcon="filter">
              {filterLabel}
            </Button>
            {actions}
          </Inline>
        </Grid>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          {resultCount ? <span className="font-semibold text-foreground">{resultCount}</span> : null}
          {appliedFilters.map((filter) => (
            <span
              key={filter}
              className="rounded-tokenFull bg-accent-soft px-2.5 py-1 text-xs font-semibold text-accent"
            >
              {filter}
            </span>
          ))}
          {appliedFilters.length && clearLabel ? (
            <button className="text-xs font-semibold text-secondary underline-offset-4 hover:underline">
              {clearLabel}
            </button>
          ) : null}
        </div>
        {popularSearches.length ? (
          <div className="flex flex-wrap gap-2 text-sm">
            {popularLabel ? <span className="text-tertiary">{popularLabel}</span> : null}
            {popularSearches.map((search) => (
              <button key={search} className="font-semibold text-accent underline-offset-4 hover:underline">
                {search}
              </button>
            ))}
          </div>
        ) : null}
      </Card.Body>
    </Card>
  );
}

export interface AppliedFilterChipsProps {
  filters: Array<{ id: string; label: ReactNode; onRemove?: () => void }>;
  clearAction?: ReactNode;
  removeLabel?: (label: ReactNode) => string;
}

export function AppliedFilterChips({ filters, clearAction, removeLabel }: AppliedFilterChipsProps) {
  if (!filters.length && !clearAction) {
    return null;
  }

  return (
    <Inline gap={2}>
      {filters.map((filter) => (
        <span
          key={filter.id}
          className="inline-flex min-h-8 items-center gap-2 rounded-tokenFull border border-border bg-surface px-3 text-xs font-semibold text-foreground"
        >
          {filter.label}
          {filter.onRemove ? (
            <button
              type="button"
              className="ds-focus rounded-tokenFull text-tertiary hover:text-foreground"
              aria-label={removeLabel ? removeLabel(filter.label) : undefined}
              onClick={filter.onRemove}
            >
              <Icon name="xCircle" size="sm" tone="inherit" aria-hidden="true" />
            </button>
          ) : null}
        </span>
      ))}
      {clearAction}
    </Inline>
  );
}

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
