import { type ReactNode } from "react";
import { Button } from "../../components/actions";
import { type IconName } from "../../icons";

export interface MarketplaceFacetItem {
  id: string;
  label: string;
  count?: number;
}

export type MarketplaceFacetSelectionMode = "single" | "multiple";

export interface MarketplaceFacetStripProps {
  title?: ReactNode;
  ariaLabel?: string;
  allLabel: string;
  items: MarketplaceFacetItem[];
  selectedId?: string;
  selectedIds?: readonly string[];
  selectionMode?: MarketplaceFacetSelectionMode;
  onSelect: (id: string) => void;
  allLeadingIcon?: IconName;
  itemLeadingIcon?: IconName;
}

export function MarketplaceFacetStrip({
  title,
  ariaLabel,
  allLabel,
  items,
  selectedId = "",
  selectedIds,
  selectionMode = selectedIds ? "multiple" : "single",
  onSelect,
  allLeadingIcon = "grid",
  itemLeadingIcon = "tag",
}: MarketplaceFacetStripProps) {
  const selectedValues = selectedIds ? new Set(selectedIds) : null;
  const multiple = selectionMode === "multiple";

  return (
    <section className="grid min-w-0 gap-2" aria-label={ariaLabel ?? (typeof title === "string" ? title : allLabel)}>
      {title ? <div className="font-heading text-sm font-semibold text-foreground">{title}</div> : null}
      <div className="w-full min-w-0 overflow-x-auto">
        <div className="flex min-w-max gap-2 pb-1">
          <Button
            tone={!selectedId && (!selectedValues || selectedValues.size === 0) ? "primary" : "ghost"}
            size="sm"
            onClick={() => onSelect("")}
            leadingIcon={allLeadingIcon}
            aria-pressed={!selectedId && (!selectedValues || selectedValues.size === 0)}
          >
            {allLabel}
          </Button>
          {items.map((item) => {
            const selected = selectedValues?.has(item.id) ?? selectedId === item.id;

            return (
              <Button
                key={item.id}
                tone={selected ? "primary" : "ghost"}
                size="sm"
                onClick={() => onSelect(item.id)}
                leadingIcon={multiple && selected ? "check" : itemLeadingIcon}
                aria-pressed={selected}
              >
                {item.count == null ? item.label : `${item.label} (${item.count})`}
              </Button>
            );
          })}
        </div>
      </div>
    </section>
  );
}
