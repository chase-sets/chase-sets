import { localProjectionCheckpointKey, projectionGroupRowsIncompleteSql } from "@chase-sets/bounded-context-runtime";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import type { CommandHandler } from "@chase-sets/event-core/command-handler";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import { parseGlobalPosition, type GlobalPosition } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { RowLeaseLostError, RowLeaseWaitTimeoutError } from "@chase-sets/event-core-postgres/row-lease";
import { coerceLocalizedTextMap, resolveLocalizedTextMap } from "@chase-sets/localization/core";
import type { CatalogRuntimeDeps } from "../../../support/authoring-support/runtime-support";
import { CatalogDomainError, type CatalogValue } from "../../../support/runtime-support/common";
import { withScopeCreationLease } from "../../provider-scope-discovery/api/proposal-bulk-creation";
import {
  catalogScopeProductDomainForProductLineKey,
  normalizeCatalogScopeProductDomain,
  type CatalogScopeProductDomain,
} from "../../scope-registry/domain/contract";
import {
  evolveReferenceRecord,
  initialReferenceRecordState,
  type ReferenceRecordCommand,
  type ReferenceRecordCreatedEvent,
  type ReferenceRecordEvent,
  type ReferenceRecordRevisedEvent,
  type ReferenceRecordState,
  type ReferenceRelationship,
} from "../domain/domain";

/**
 * Search makes one page address from the key of every `set` and `expansion`
 * record, whichever of the two types it has, and refuses a second record with
 * the same address. These are the checks that keep such a record from being
 * written. Callers that go on to write hold the scope creation lease.
 */
type SetKeyDeps = Pick<CatalogRuntimeDeps, "db" | "eventStore">;

export type SetKeyHolder = Readonly<{
  referenceRecordId: string;
  typeKey: string;
  key: string;
  name: string;
  productDomain: CatalogScopeProductDomain | null;
}>;

/** The first events of a record may say nothing of its attributes and relationships. */
type RecordFacts = Readonly<{
  typeKey: string | null;
  key: string | null;
  attributes: Readonly<Record<string, CatalogValue>> | undefined;
  relationships: readonly ReferenceRelationship[] | undefined;
}>;

const RECORDS_PROJECTION = "catalog-reference-data-projection";
const RECORDS_CHECKPOINT = localProjectionCheckpointKey("catalog", RECORDS_PROJECTION);

/**
 * The position up to which the read model surely shows every record: what the worker's projection has applied, before
 * the first event of a stream that waits for a repair. It is 0 while rows can be missing: before the first replay
 * ends, during a rebuild and after a crash emptied them.
 */
const shownThroughSql = `SELECT CASE
         WHEN ${projectionGroupRowsIncompleteSql({ targetContextName: 1, projectionName: 2, checkpointKeys: 3 })} THEN 0
         ELSE COALESCE((
           SELECT LEAST(checkpoint.last_global_position, (
             SELECT min(blocked.first_blocked_global_position) - 1
             FROM event_projection_blocked_streams AS blocked
             WHERE blocked.projection_key = checkpoint.checkpoint_key
               AND blocked.state IN ('blocked', 'retrying')
           ))
           FROM event_subscription_checkpoints AS checkpoint
           WHERE checkpoint.checkpoint_key = ANY($3::text[])
         ), 0)
       END::text AS shown_through`;
const shownThroughParameters = ["catalog", RECORDS_PROJECTION, [RECORDS_CHECKPOINT]] as const;

type HolderRow = Readonly<{
  reference_record_id: string;
  type_key: string;
  key: string;
  name: string;
  attributes: RecordFacts["attributes"] | null;
  relationships: RecordFacts["relationships"] | null;
  product_domain: CatalogScopeProductDomain | null;
}>;

const SET_TYPE_KEYS: readonly string[] = ["expansion", "set"];
const RECORD_STREAM_PREFIX = "catalog.reference-record-";
const GAME_NAMES: Readonly<Record<CatalogScopeProductDomain, string>> = {
  pokemon: "Pokemon",
  magic: "Magic: The Gathering",
  yugioh: "Yu-Gi-Oh!",
  "one-piece": "One Piece",
  lorcana: "Disney Lorcana",
};

export function isSetTypeKey(typeKey: string | null): boolean {
  return typeKey !== null && SET_TYPE_KEYS.includes(typeKey);
}

/** The address Discovery makes from a key. `searchAddressSql` is the same rule for stored keys. */
function searchAddress(key: string): string {
  return key
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

const searchAddressSql = String.raw`trim(BOTH '-' FROM regexp_replace(
         lower(replace(regexp_replace(normalize(records.key, NFKD), '[\u0300-\u036f]', '', 'g'), '&', ' and ')),
         '[^a-z0-9]+', '-', 'g'))`;

/**
 * Every other set or expansion whose key gives the same page address, also one
 * the read models do not show yet. Looking for those takes the lock every
 * append waits for, so a caller that writes nothing asks for `projectedOnly`.
 */
export async function findSetKeyHolders(
  deps: SetKeyDeps,
  input: Readonly<{ key: string; referenceRecordId: string; projectedOnly?: boolean }>,
): Promise<readonly SetKeyHolder[]> {
  const address = searchAddress(input.key);
  if (!address) {
    return [];
  }
  let shownThrough = input.projectedOnly ? null : await readShownThrough(deps.db);
  let unprojected: ReadonlyMap<string, HolderRow> = new Map();
  let projected: readonly HolderRow[];
  for (;;) {
    // Read before the read models, so a record they start to show meanwhile is seen twice, never missed.
    if (shownThrough !== null) {
      unprojected = await readRecordsAfter(deps, shownThrough);
    }
    const read = await readProjectedHolders(deps.db, address);
    projected = read.holders;
    if (shownThrough === null || BigInt(read.shownThrough) >= BigInt(shownThrough)) {
      break;
    }
    // The read model lost rows since, as when a rebuild begins, so more has to come from the events.
    shownThrough = read.shownThrough;
  }
  const rows = [
    ...projected.filter((row) => !unprojected.has(row.reference_record_id)),
    ...[...unprojected.values()].filter((row) => isSetTypeKey(row.type_key) && searchAddress(row.key) === address),
  ].filter((row) => row.reference_record_id !== input.referenceRecordId);
  return Promise.all(
    rows.map(async (row) => ({
      referenceRecordId: row.reference_record_id,
      typeKey: row.type_key,
      key: row.key,
      name: row.name,
      productDomain:
        row.product_domain ??
        (await productDomainOf(deps, {
          typeKey: row.type_key,
          key: row.key,
          attributes: row.attributes ?? {},
          relationships: row.relationships ?? [],
        })),
    })),
  );
}

async function readShownThrough(db: PgQueryable): Promise<GlobalPosition> {
  const result = await db.query<{ shown_through: string }>(shownThroughSql, shownThroughParameters);
  return parseGlobalPosition(result.rows[0]!.shown_through);
}

/** The holders the read model shows, and in the same statement how far it can be trusted. */
async function readProjectedHolders(
  db: PgQueryable,
  address: string,
): Promise<Readonly<{ holders: readonly HolderRow[]; shownThrough: GlobalPosition }>> {
  const result = await db.query<Readonly<{ shown_through: string; holder: HolderRow | null }>>(
    `SELECT shown.shown_through, to_jsonb(holders) AS holder
     FROM (${shownThroughSql}) AS shown
     LEFT JOIN (
       SELECT records.reference_record_id, records.type_key, records.key, records.name,
              records.attributes, records.relationships, scopes.product_domain
       FROM catalog_reference_records records
       LEFT JOIN catalog_scope_records scopes ON scopes.reference_record_id = records.reference_record_id
       WHERE records.type_key = ANY($4::text[])
         AND ${searchAddressSql} = $5
     ) AS holders ON true
     ORDER BY holders.reference_record_id`,
    [...shownThroughParameters, SET_TYPE_KEYS, address],
  );
  return {
    holders: result.rows.flatMap((row) => (row.holder ? [row.holder] : [])),
    shownThrough: parseGlobalPosition(result.rows[0]!.shown_through),
  };
}

/** The game each record belongs to; null for a record of no known game. */
export async function readProductDomains(
  deps: Pick<SetKeyDeps, "db" | "eventStore">,
  referenceRecordIds: readonly string[],
): Promise<ReadonlyMap<string, CatalogScopeProductDomain | null>> {
  const registered = await deps.db.query<{ reference_record_id: string; product_domain: CatalogScopeProductDomain }>(
    `SELECT reference_record_id, product_domain
     FROM catalog_scope_records
     WHERE reference_record_id = ANY($1::text[])`,
    [referenceRecordIds],
  );
  const domains = new Map<string, CatalogScopeProductDomain | null>(
    registered.rows.map((row) => [row.reference_record_id, row.product_domain ?? null]),
  );
  for (const id of referenceRecordIds) {
    if (!domains.get(id)) {
      domains.set(id, await productDomainOf(deps, await readRecord(deps, id)));
    }
  }
  return domains;
}

/**
 * The Reference Record command handler for operators and agents. It refuses to
 * give a set or expansion a key another one holds and names that record. A
 * record that keeps its key is not checked, so one that already shares its key
 * can still be corrected.
 */
export function refuseHeldSetKeys(
  deps: SetKeyDeps,
  handler: CommandHandler<ReferenceRecordCommand, ReferenceRecordState, ReferenceRecordEvent>,
): typeof handler {
  return async (input) => {
    const claim = await claimedSetKey(deps, input);
    if (!claim) {
      return handler(input);
    }
    let result: Awaited<ReturnType<typeof handler>> | undefined;
    try {
      await withScopeCreationLease(deps.db, async (lease) => {
        const [holder] = await findSetKeyHolders(deps, claim);
        if (holder) {
          throw new CatalogDomainError(heldKeyMessage(claim.key, holder));
        }
        await lease.confirm();
        result = await handler(input);
      });
    } catch (error) {
      // Losing the lease after the write does not undo it.
      if (!result) {
        throw error instanceof RowLeaseWaitTimeoutError || error instanceof RowLeaseLostError
          ? new CatalogDomainError("Other sets are being created right now, so nothing was changed. Try again shortly.")
          : error;
      }
    }
    return result!;
  };
}

function heldKeyMessage(key: string, holder: SetKeyHolder): string {
  const game = holder.productDomain ? `${GAME_NAMES[holder.productDomain]} ` : "";
  return (
    `The key "${key}" is taken. "${holder.name}" (${game}${holder.typeKey} ${holder.referenceRecordId}) has the key ` +
    `"${holder.key}", and each set or expansion needs its own page address. Choose another key.`
  );
}

/** The key a command newly gives a set or expansion. A malformed one is left for the command itself to refuse. */
async function claimedSetKey(
  deps: Pick<SetKeyDeps, "eventStore">,
  input: Readonly<{ streamId: string; command: ReferenceRecordCommand }>,
): Promise<Readonly<{ key: string; referenceRecordId: string }> | null> {
  const { command } = input;
  if (command.type !== "CreateReferenceRecord" && command.type !== "ReviseReferenceRecord") {
    return null;
  }
  if (typeof command.typeKey !== "string" || typeof command.key !== "string") {
    return null;
  }
  const key = command.key.trim().toLowerCase();
  if (!isSetTypeKey(command.typeKey.trim().toLowerCase()) || !searchAddress(key)) {
    return null;
  }
  const referenceRecordId = input.streamId.slice(RECORD_STREAM_PREFIX.length);
  if (command.type === "ReviseReferenceRecord") {
    const current = await readRecord(deps, referenceRecordId);
    if (isSetTypeKey(current.typeKey) && searchAddress(current.key ?? "") === searchAddress(key)) {
      return null;
    }
  }
  return { key, referenceRecordId };
}

/** Records created or revised after a position, as their latest event has them. */
async function readRecordsAfter(
  deps: Pick<SetKeyDeps, "eventStore">,
  shownThrough: GlobalPosition,
): Promise<ReadonlyMap<string, HolderRow>> {
  const records = new Map<string, HolderRow>();
  let afterGlobalPosition = shownThrough;
  for (;;) {
    const page = await deps.eventStore.readAll({
      afterGlobalPosition,
      eventTypes: ["catalog.reference-record.created", "catalog.reference-record.revised"],
      streamPrefixes: [RECORD_STREAM_PREFIX],
    });
    const last = page.at(-1);
    if (!last) {
      return records;
    }
    for (const event of page) {
      const data = event.payload as unknown as (ReferenceRecordCreatedEvent | ReferenceRecordRevisedEvent)["data"];
      const id = event.streamId.slice(RECORD_STREAM_PREFIX.length);
      records.set(id, {
        reference_record_id: id,
        type_key: data.typeKey,
        key: data.key,
        name: resolveLocalizedTextMap(coerceLocalizedTextMap(data.name)),
        attributes: data.attributes,
        relationships: data.relationships,
        product_domain: null,
      });
    }
    afterGlobalPosition = last.globalPosition;
  }
}

async function readRecord(
  deps: Pick<SetKeyDeps, "eventStore">,
  referenceRecordId: string,
): Promise<ReferenceRecordState> {
  const history = await readCompleteStream(deps.eventStore, {
    streamId: `${RECORD_STREAM_PREFIX}${referenceRecordId}`,
  });
  const codec = createPassthroughDomainEventCodec<ReferenceRecordEvent>();
  return history.reduce(
    (state, stored) => evolveReferenceRecord(state, codec.decode(stored)),
    initialReferenceRecordState,
  );
}

/** The game of a record the Scope Registry does not show (yet), from the product line it is part of. */
async function productDomainOf(
  deps: Pick<SetKeyDeps, "eventStore">,
  record: RecordFacts,
  seen: ReadonlySet<string> = new Set(),
): Promise<CatalogScopeProductDomain | null> {
  const explicit = record.attributes?.["product-domain"];
  const own = normalizeCatalogScopeProductDomain(typeof explicit === "string" ? explicit : null);
  if (record.typeKey === "product-line") {
    return catalogScopeProductDomainForProductLineKey(record.key ?? "") ?? own;
  }
  for (const { relationshipType, referenceId } of record.relationships ?? []) {
    if (relationshipType !== "part-of" || seen.has(referenceId)) {
      continue;
    }
    const parent = await readRecord(deps, referenceId);
    const domain = await productDomainOf(deps, parent, new Set([...seen, referenceId]));
    if (domain) {
      return domain;
    }
  }
  return own;
}
