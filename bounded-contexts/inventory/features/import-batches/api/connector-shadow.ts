import { createHash } from "node:crypto";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import { InventoryDomainError } from "../../../support/runtime-support/common";
import { listStorageLocations } from "../../storage-locations/read-model/queries";
import type { ImportCsvRow } from "../domain/csv";
import { INVENTORY_IMPORT_CONNECTOR_SHADOW_JOB_KIND } from "../domain/job-kinds";
import {
  holdsConnectorShadow,
  lockConnectorShadows,
  noteConnectorShadowRefusal,
  recordConnectorShadow,
  removeSupersededConnectorShadows,
  supersedeConnectorShadows,
} from "../read-model/connector-shadows";

/** One TCGplayer Live export a seller's paired connector captured, as Channels admitted it. */
export type InventoryConnectorLiveSnapshot = Readonly<{
  accountId: string;
  connectionId: string;
  snapshotId: string;
  /** The channel's admission order for this export; a lower one never replaces a higher one. */
  exportSequence: string;
  capturedAt: string;
  contentSha256: string;
  /** The export's rows with their TCGplayer Live columns, numbered as in the file. */
  rows: readonly ImportCsvRow[];
}>;

export type InventoryConnectorShadowReceipt = Readonly<{
  batchId: string;
  /** queued: validating or validated; superseded: a newer export already replaced it; refused: Inventory could not read it. */
  outcome: "queued" | "superseded" | "refused";
  /** Why Inventory could not read it. */
  refusal?: string;
}>;

type CreateIdentity = Readonly<{
  batchId: string;
  jobId: string;
  inputId: string;
  inputFingerprint: string;
  jobKind: typeof INVENTORY_IMPORT_CONNECTOR_SHADOW_JOB_KIND;
}>;

export type ConnectorShadowDependencies = Readonly<{
  db: PgQueryable;
  enqueue: (
    params: Readonly<{
      accountId: AccountId;
      parsedRows: readonly ImportCsvRow[];
      sourceKey: "tcgplayer-csv";
      quantityMode: "replace";
      defaultStorageLocationId: string | null;
      sourceFilename: null;
    }>,
    context: EventStoreContext,
    identity: CreateIdentity,
  ) => Promise<unknown>;
}>;

export const connectorShadowCommitRefusal =
  "This import was checked automatically from your TCGplayer listings to show how they match the Catalog. It is never applied.";

/** A commit or row fix of a connector shadow, refused wherever it is attempted. */
export class ConnectorShadowRefused extends InventoryDomainError {
  constructor() {
    super(connectorShadowCommitRefusal);
  }
}

/**
 * The execution-time guard: run first inside the transaction that would write a row's stock, so
 * a commit queued by any release, or one that raced the marker, writes nothing.
 */
export async function refuseConnectorShadowCommit(db: PgQueryable, batchId: string): Promise<void> {
  if (await holdsConnectorShadow(db, batchId)) throw new ConnectorShadowRefused();
}

/** The same snapshot always names the same batch, job and staged input; its content pins the job. */
export function connectorShadowIdentity(snapshot: InventoryConnectorLiveSnapshot): CreateIdentity {
  const seed = `connector-shadow:${snapshot.accountId}:${snapshot.connectionId}:${snapshot.snapshotId}`;
  return {
    batchId: `imb_${digest(seed).slice(0, 24)}`,
    jobId: `job_${digest(`job:${seed}`).slice(0, 24)}`,
    inputId: `job_input_${digest(`input:${seed}`).slice(0, 24)}`,
    jobKind: INVENTORY_IMPORT_CONNECTOR_SHADOW_JOB_KIND,
    inputFingerprint: digest(
      JSON.stringify({
        accountId: snapshot.accountId,
        connectionId: snapshot.connectionId,
        snapshotId: snapshot.snapshotId,
        contentSha256: snapshot.contentSha256,
      }),
    ),
  };
}

/** Inventory acts for the seller's account here without a person, as the import worker does for their uploads. */
export function connectorShadowContext(accountId: string): EventStoreContext {
  return {
    tenantId: "tnt_inventory_connector_shadow",
    audit: { performedByUserId: "usr_inventory_connector_shadow", forAccountId: accountId as AccountId },
  };
}

/**
 * Turns an admitted Live export into a replace-mode TCGplayer import batch that measures how the
 * seller's listings resolve, without any seller action. Idempotent per snapshot: a replay finds the
 * same batch. An export Inventory cannot read is recorded on its marker and passed, so Channels moves
 * on; any other failure propagates and Channels retries the same snapshot.
 *
 * Runs in one Inventory transaction under the connection's lock, taken before any marker is read
 * or written: a batch and its job are only ever created after their own marker, while it is the
 * connection's current one, so a replay can never recreate a superseded or removed shadow.
 */
export async function ingestConnectorLiveSnapshot(
  deps: ConnectorShadowDependencies,
  input: InventoryConnectorLiveSnapshot,
): Promise<InventoryConnectorShadowReceipt> {
  const snapshot = readConnectorLiveSnapshot(input);
  const identity = connectorShadowIdentity(snapshot);
  const marker = {
    batchId: identity.batchId,
    accountId: snapshot.accountId,
    connectionId: snapshot.connectionId,
    snapshotId: snapshot.snapshotId,
    exportSequence: snapshot.exportSequence,
    jobId: identity.jobId,
    inputId: identity.inputId,
    capturedAt: snapshot.capturedAt,
  };
  await lockConnectorShadows(deps.db, marker);
  await recordConnectorShadow(deps.db, marker);
  let outcome: InventoryConnectorShadowReceipt["outcome"] = "queued";
  let refusal: string | undefined;
  // The locked read of the marker just written decides: only the connection's current shadow gets a batch.
  if (await supersedeConnectorShadows(deps.db, marker)) {
    outcome = "superseded";
  } else {
    // Any active location reads the rows; the batch never moves stock, so the choice decides nothing.
    const [location] = await listStorageLocations(deps.db, { accountId: snapshot.accountId, limit: 1 });
    try {
      await deps.enqueue(
        {
          accountId: snapshot.accountId as AccountId,
          parsedRows: snapshot.rows,
          sourceKey: "tcgplayer-csv",
          quantityMode: "replace",
          defaultStorageLocationId: location?.storage_location_id ?? null,
          sourceFilename: null,
        },
        connectorShadowContext(snapshot.accountId),
        identity,
      );
    } catch (error) {
      if (!(error instanceof InventoryDomainError)) throw error;
      await noteConnectorShadowRefusal(deps.db, marker, error.message);
      outcome = "refused";
      refusal = error.message;
    }
  }
  await removeSupersededConnectorShadows(deps.db, marker);
  return { batchId: identity.batchId, outcome, ...(refusal === undefined ? {} : { refusal }) };
}

function readConnectorLiveSnapshot(input: InventoryConnectorLiveSnapshot): InventoryConnectorLiveSnapshot {
  const text = (value: unknown) => typeof value === "string" && value.trim() === value && value.length > 0;
  if (
    !text(input.accountId) ||
    !text(input.connectionId) ||
    !text(input.snapshotId) ||
    typeof input.exportSequence !== "string" ||
    !/^[1-9]\d{0,18}$/.test(input.exportSequence) ||
    typeof input.capturedAt !== "string" ||
    !Number.isFinite(Date.parse(input.capturedAt)) ||
    typeof input.contentSha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(input.contentSha256) ||
    !Array.isArray(input.rows) ||
    input.rows.length === 0
  )
    throw new Error("Inventory connector Live snapshot is malformed.");
  return input;
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
