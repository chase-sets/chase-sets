import { createHash } from "node:crypto";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { CatalogItemResolvedAliasEntry } from "../../catalog-items/domain/domain";
import {
  countCatalogItemsForAliasText,
  listPublishableCatalogItemAliases,
  listPublishableReferenceRecordAliases,
  type CatalogItemAliasRow,
  type CatalogReferenceRecordAliasRow,
} from "./queries";

// ---------------------------------------------------------------------------
// Resolved Alias facts
//
// The canonical resolver for the published alias fact, shared by live recompute,
// backfill, rebuild, replay, and tests. It reads only publishable
// (accepted / auto-accepted) aliases for a target and folds them into one stable
// fact per (target, alias language) with a deterministic resolved hash.
//
// What was published is read from the target's own stream, never from the stored
// rows: those say what was computed last, and a publish can fail after that.
//
// Removal is explicit: a language that was published and has no publishable alias
// left (because every alias was revoked or rejected) resolves to an empty alias
// list. Its hash differs from the published one, so a retraction is published
// that downstream search and display act on, instead of an alias silently
// disappearing. A language that was never published has nothing to retract.
//
// Downstream consumers read this fact and never inspect alias candidates,
// provider profiles, or the review state machine, mirroring the Resolved Display
// Identity boundary.
// ---------------------------------------------------------------------------

/** Resolver version. Bump when the fact shape or fold rules change. */
export const ALIAS_RESOLVER_VERSION = 1;

/** Multiple targets sharing a normalized alias text is the broad-alias case. */
const BROAD_ALIAS_FANOUT_THRESHOLD = 2;

export type AliasTargetKind = "catalog-item" | "reference-record";

export type ResolvedAliases = Readonly<{
  targetId: string;
  aliasLanguageCode: string;
  aliases: readonly CatalogItemResolvedAliasEntry[];
  resolvedAliasHash: string;
  resolverVersion: number;
}>;

export type PublishedAliases = Readonly<{
  /** The newest event of the target's stream when the hashes were read. */
  streamVersion: number;
  /** The hash of the last fact published for each alias language, by lowercase code. */
  hashByLanguage: ReadonlyMap<string, string>;
}>;

const TARGETS = {
  "catalog-item": {
    streamPrefix: "catalog.item-",
    resolvedEventType: "catalog.catalog-item.aliases-resolved",
    resolvedTable: "catalog_item_resolved_aliases",
    idColumn: "catalog_item_id",
    listPublishableAliases: listPublishableCatalogItemAliases,
  },
  "reference-record": {
    streamPrefix: "catalog.reference-record-",
    resolvedEventType: "catalog.reference-record.aliases-resolved",
    resolvedTable: "catalog_reference_record_resolved_aliases",
    idColumn: "reference_record_id",
    listPublishableAliases: listPublishableReferenceRecordAliases,
  },
} as const;

export function aliasTargetStreamId(kind: AliasTargetKind, targetId: string): string {
  return `${TARGETS[kind].streamPrefix}${targetId}`;
}

/**
 * Read what the target last published, and the stream version that is true for.
 * Returns null when the target was never created or its draft was removed.
 * Catalog Item facts spell a regional code as `zh-TW`, the resolver as `zh-tw`.
 */
export async function loadPublishedAliases(
  db: PgQueryable,
  kind: AliasTargetKind,
  targetId: string,
): Promise<PublishedAliases | null> {
  const result = await db.query<{
    stream_version: string | null;
    draft_removed: boolean | null;
    published_hashes: Readonly<Record<string, string>> | null;
  }>(
    `SELECT
       MAX(stream_version)::text AS stream_version,
       BOOL_OR(event_type = 'catalog.catalog-item.draft-removed') AS draft_removed,
       (SELECT jsonb_object_agg(fact.language_code, fact.resolved_alias_hash)
        FROM (
          SELECT DISTINCT ON (lower(payload->>'aliasLanguageCode'))
            lower(payload->>'aliasLanguageCode') AS language_code,
            payload->>'resolvedAliasHash' AS resolved_alias_hash
          FROM event_store_events
          WHERE stream_id = $1 AND event_type = $2
          ORDER BY lower(payload->>'aliasLanguageCode'), stream_version DESC
        ) AS fact) AS published_hashes
     FROM event_store_events
     WHERE stream_id = $1`,
    [aliasTargetStreamId(kind, targetId), TARGETS[kind].resolvedEventType],
  );
  const row = result.rows[0];
  if (!row?.stream_version || row.draft_removed) {
    return null;
  }
  return {
    streamVersion: Number(row.stream_version),
    hashByLanguage: new Map(Object.entries(row.published_hashes ?? {})),
  };
}

/**
 * Resolve the publishable aliases of one target into facts, one per alias
 * language, plus an empty fact for each published language that has none left.
 * The broad flag is computed from publishable cardinality so Discovery can
 * down-weight species-style aliases.
 */
export async function resolveAliases(
  db: PgQueryable,
  kind: AliasTargetKind,
  targetId: string,
  publishedLanguageCodes: Iterable<string>,
): Promise<readonly ResolvedAliases[]> {
  const rows: readonly (CatalogItemAliasRow | CatalogReferenceRecordAliasRow)[] = await TARGETS[
    kind
  ].listPublishableAliases(db, targetId);
  const broadByText = await broadFlagsByAliasText(db, rows);
  const byLanguage = groupByLanguage(rows);
  for (const languageCode of publishedLanguageCodes) {
    if (!byLanguage.has(languageCode)) {
      byLanguage.set(languageCode, []);
    }
  }

  return [...byLanguage.entries()].map(([aliasLanguageCode, languageRows]) => {
    const aliases = sortResolvedEntries(languageRows.map((row) => toResolvedAliasEntry(row, broadByText)));
    return {
      targetId,
      aliasLanguageCode,
      aliases,
      resolverVersion: ALIAS_RESOLVER_VERSION,
      resolvedAliasHash: resolvedAliasHash(kind, targetId, aliasLanguageCode, aliases),
    };
  });
}

/**
 * Store the facts as the target's current computed state. A stored language that
 * is not among them was computed once but never published, so its row goes.
 */
export async function storeResolvedAliases(
  db: PgQueryable,
  kind: AliasTargetKind,
  targetId: string,
  facts: readonly ResolvedAliases[],
  resolvedAt: string,
): Promise<void> {
  const { resolvedTable, idColumn } = TARGETS[kind];
  await db.query(`DELETE FROM ${resolvedTable} WHERE ${idColumn} = $1 AND alias_language_code <> ALL($2::text[])`, [
    targetId,
    facts.map((fact) => fact.aliasLanguageCode),
  ]);
  for (const fact of facts) {
    await db.query(
      `INSERT INTO ${resolvedTable} (
         ${idColumn},
         alias_language_code,
         aliases,
         resolved_alias_hash,
         resolver_version,
         resolved_at,
         updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $6)
       ON CONFLICT (${idColumn}, alias_language_code) DO UPDATE SET
         aliases = EXCLUDED.aliases,
         resolved_alias_hash = EXCLUDED.resolved_alias_hash,
         resolver_version = EXCLUDED.resolver_version,
         resolved_at = EXCLUDED.resolved_at,
         updated_at = EXCLUDED.updated_at`,
      [
        targetId,
        fact.aliasLanguageCode,
        JSON.stringify(fact.aliases),
        fact.resolvedAliasHash,
        fact.resolverVersion,
        resolvedAt,
      ],
    );
  }
}

// --- Folding helpers -------------------------------------------------------

async function broadFlagsByAliasText(
  db: PgQueryable,
  rows: readonly { normalized_alias_text: string; alias_language_code: string }[],
): Promise<Map<string, boolean>> {
  const uniqueTexts = new Map<string, { normalizedAliasText: string; aliasLanguageCode: string }>();
  for (const row of rows) {
    const key = aliasTextKey(row.normalized_alias_text, row.alias_language_code);
    if (!uniqueTexts.has(key)) {
      uniqueTexts.set(key, {
        normalizedAliasText: row.normalized_alias_text,
        aliasLanguageCode: row.alias_language_code,
      });
    }
  }

  const entries = await Promise.all(
    [...uniqueTexts.entries()].map(async ([key, text]) => {
      const count = await countCatalogItemsForAliasText(db, text.normalizedAliasText, text.aliasLanguageCode);
      return [key, count >= BROAD_ALIAS_FANOUT_THRESHOLD] as const;
    }),
  );

  return new Map(entries);
}

function toResolvedAliasEntry(
  row: CatalogItemAliasRow | CatalogReferenceRecordAliasRow,
  broadByText: ReadonlyMap<string, boolean>,
): CatalogItemResolvedAliasEntry {
  return {
    aliasHash: row.alias_hash,
    aliasText: row.alias_text,
    normalizedAliasText: row.normalized_alias_text,
    aliasType: row.alias_type,
    confidence: row.confidence,
    broad: broadByText.get(aliasTextKey(row.normalized_alias_text, row.alias_language_code)) ?? false,
    providerKey: row.provider_key,
    sourceCategory: row.source_category,
  };
}

function groupByLanguage<TRow extends { alias_language_code: string }>(rows: readonly TRow[]): Map<string, TRow[]> {
  const byLanguage = new Map<string, TRow[]>();
  for (const row of rows) {
    const languageCode = normalizeLanguageCode(row.alias_language_code);
    const bucket = byLanguage.get(languageCode);
    if (bucket) {
      bucket.push(row);
    } else {
      byLanguage.set(languageCode, [row]);
    }
  }
  return byLanguage;
}

function sortResolvedEntries<TEntry extends { normalizedAliasText: string; aliasHash: string }>(
  entries: readonly TEntry[],
): TEntry[] {
  return [...entries].sort((left, right) =>
    left.normalizedAliasText === right.normalizedAliasText
      ? left.aliasHash.localeCompare(right.aliasHash)
      : left.normalizedAliasText.localeCompare(right.normalizedAliasText),
  );
}

function resolvedAliasHash(
  targetKind: AliasTargetKind,
  targetId: string,
  aliasLanguageCode: string,
  aliases: readonly CatalogItemResolvedAliasEntry[],
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        targetKind,
        targetId,
        aliasLanguageCode,
        resolverVersion: ALIAS_RESOLVER_VERSION,
        aliases: aliases.map((alias) => ({
          aliasHash: alias.aliasHash,
          aliasText: alias.aliasText,
          normalizedAliasText: alias.normalizedAliasText,
          aliasType: alias.aliasType,
          confidence: alias.confidence,
          broad: alias.broad,
          providerKey: alias.providerKey,
          sourceCategory: alias.sourceCategory,
        })),
      }),
    )
    .digest("hex");
}

function aliasTextKey(normalizedAliasText: string, aliasLanguageCode: string): string {
  return `${normalizedAliasText}\u0000${normalizeLanguageCode(aliasLanguageCode)}`;
}

function normalizeLanguageCode(value: string | null | undefined): string {
  const normalized = value?.trim().toLowerCase();
  return normalized && normalized.length > 0 ? normalized : "en";
}
