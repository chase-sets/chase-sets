import type { StoredEvent } from "@chase-sets/event-core/storage";
import type { LocalizedTextMap } from "../../../../support/runtime-support/common";
import type { CatalogItemCommand } from "../../../catalog-items/domain/domain";
import type { SourceObservationState } from "../../domain/domain";
import { otherPrintNote } from "../providers/tcgdex/other-print-note";
import { pictureNoteOf } from "./picture-note";
import {
  catalogProviderPromotionPlanFingerprint,
  type CatalogProviderPromotionCommandPlan,
} from "./provider-promotion-command-planner";

type Normalized = NonNullable<SourceObservationState["normalized"]>;
type Plan = CatalogProviderPromotionCommandPlan;

/** The same plan with this description, or for `null` with one that keeps the Item's own. */
export function planWithNote(plan: Plan, note: string | null): Plan {
  const commands = plan.commands.map((command): CatalogItemCommand => {
    if (command.type === "CreateCatalogItem") return { ...command, description: english(note ?? "") };
    if (command.type !== "ReviseCatalogItemMetadata") return command;
    const { type, languageCode, title, subtitle } = command;
    return { type, languageCode, title, subtitle, ...(note === null ? {} : { description: english(note) }) };
  });
  return { ...plan, commands, planFingerprint: catalogProviderPromotionPlanFingerprint({ ...plan, commands }) };
}

/**
 * The plans that differ only in the picture note this record's promotion may have written: today's, the one in the
 * record's own words as earlier releases wrote it, and none. A refresh that kept the Item's picture also kept its
 * note, whatever this record says, or left the description.
 */
export function plansWithAnyNote(plan: Plan, normalized: Normalized): readonly Plan[] {
  if (normalized.kind !== "pokemon-card") return [plan];
  const notes = new Set<string | null>([pictureNoteOf(normalized), normalized.imageDisclaimer ?? "", ""]);
  if (plan.mode === "refresh") notes.add(otherPrintNote).add(null);
  return [...notes].map((note) => planWithNote(plan, note));
}

/** A plan that creates an Item, with the note the Item was created with if this record's promotion may have written it. */
export function planAsCreated(plan: Plan, normalized: Normalized, history: readonly Pick<StoredEvent, "payload">[]) {
  const written = descriptionOf(history[0]?.payload);
  return (
    plansWithAnyNote(plan, normalized).find(
      ({ commands }) => written !== undefined && commands.some((command) => descriptionOf(command) === written),
    ) ?? plan
  );
}

function english(words: string): LocalizedTextMap {
  return { defaultLocale: "en", values: { en: words } };
}

/** The English words, "" for a description without any: a stored one leaves blank words out. */
function descriptionOf(source: unknown): string | undefined {
  const description = (source as { description?: { values?: { en?: string } } } | undefined)?.description;
  return description ? (description.values?.en ?? "") : undefined;
}
