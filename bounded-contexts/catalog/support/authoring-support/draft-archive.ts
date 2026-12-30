import type { CommandHandler } from "@chase-sets/event-core/command-handler";
import type { AggregateRepository } from "@chase-sets/event-core/aggregate-repository";
import type { DomainEvent } from "@chase-sets/event-core/domain";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { CatalogDomainError } from "../runtime-support/common";

/**
 * The published records that use a record, by kind. A deprecated Category still holds what was filed
 * under it, so it counts. Draft and archived records do not: they are not shown to anyone.
 */
const publishedUses = {
  category: `SELECT 'category' AS kind, name FROM catalog_admin_category_list_pages
     WHERE parent_category_id = $1 AND status IN ('active', 'deprecated')
     UNION ALL
     SELECT 'item', title FROM catalog_items WHERE category_ids ? $1 AND status = 'active'
     UNION ALL
     SELECT 'display template', name FROM catalog_display_templates
     WHERE target_kind = 'category' AND target_id = $1 AND status = 'active'
     UNION ALL
     SELECT 'product measure profile', name FROM catalog_product_measure_profiles
     WHERE match_category_ids ? $1 AND status <> 'archived'`,
  blueprint: `SELECT 'item' AS kind, title AS name FROM catalog_items WHERE blueprint_id = $1 AND status = 'active'
     UNION ALL
     SELECT 'display template', name FROM catalog_display_templates
     WHERE target_kind = 'blueprint' AND target_id = $1 AND status = 'active'
     UNION ALL
     SELECT 'product measure profile', name FROM catalog_product_measure_profiles
     WHERE match_blueprint_id = $1 AND status <> 'archived'`,
  item: `SELECT 'item' AS kind, title AS name FROM catalog_items
     WHERE status = 'active' AND catalog_item_id IN (
       SELECT container_catalog_item_id FROM catalog_resolved_product_contents WHERE contained_catalog_item_id = $1
     )
     UNION ALL
     SELECT 'display template', name FROM catalog_display_templates
     WHERE target_kind = 'catalog-item' AND target_id = $1 AND status = 'active'`,
} as const;

/** How many of the records that use a draft its refusal names. */
const NAMED_USES = 3;

export async function assertDraftIsUnused(
  db: PgQueryable,
  kind: keyof typeof publishedUses,
  id: string,
): Promise<void> {
  const { rows } = await db.query<{ kind: string; name: string; total: number }>(
    `SELECT kind, name, COUNT(*) OVER ()::integer AS total FROM (${publishedUses[kind]}) AS uses
     ORDER BY kind, name LIMIT ${NAMED_USES}`,
    [id],
  );
  const [first] = rows;
  if (!first) return;

  const named = rows.map((use) => `${use.kind} "${use.name}"`).join(", ");
  const more = first.total > rows.length ? ` and ${first.total - rows.length} more` : "";
  throw new CatalogDomainError(`This draft can't be archived because something published uses it: ${named}${more}.`);
}

/**
 * Archives a draft only while nothing published uses it. A record that was published goes by the
 * rules of its own lifecycle alone.
 */
export function withDraftArchiveCheck<
  Command extends Readonly<{ type: string }>,
  State extends Readonly<{ id: string | null; status: string }>,
  Event extends DomainEvent,
>(
  config: Readonly<{
    db: PgQueryable;
    kind: keyof typeof publishedUses;
    archive: Command["type"];
    repository: AggregateRepository<State, Event>;
    commandHandler: CommandHandler<Command, State, Event>;
  }>,
): CommandHandler<Command, State, Event> {
  return async (input) => {
    if (input.command.type !== config.archive) return config.commandHandler(input);

    const { state, version } = await config.repository.load(input.streamId);
    if (state.id === null || state.status !== "draft") return config.commandHandler(input);

    await assertDraftIsUnused(config.db, config.kind, state.id);
    // The draft must not be published between this check and the aggregate decision.
    return config.commandHandler({ ...input, expectedVersion: input.expectedVersion ?? version });
  };
}
