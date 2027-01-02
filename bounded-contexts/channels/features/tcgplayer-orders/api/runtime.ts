import { randomUUID } from "node:crypto";
import { canaryPageClaim } from "../../outbound-sync/domain/ready-to-ship-canary";
import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type {
  ChannelReconciliationRuntimeDependencies,
  ChannelSaleCanceller,
  ChannelSaleHolds,
} from "../../reconciliation/domain/contracts";
type RecordExternalChannelSale = ChannelReconciliationRuntimeDependencies["channelSaleRecorder"];
import type { ConnectorTransportServices } from "../../connector-feed/api/transport";
import type { ChannelSkuReadPort } from "../../connector-feed/domain/sku-reads";
import { hashChannelDesiredState } from "../../listing-composition/domain/canonical";
import {
  channelSaleFingerprint,
  recordMappedChannelSale,
  rememberRecordedSale,
} from "../../reconciliation/api/sale-recorder";
import { reconcileOrderAttention } from "../../connection-attention/read-model/order-contributions";
import type { ChannelOrderAttentionReason } from "../../connection-attention/domain/order-contribution";
import {
  ambiguousLineIndexes,
  assertTcgplayerOrderRecord,
  composeTcgplayerOrderInbound,
  historyAbsorptionPullId,
  isHistoryAbsorptionPull,
  pullSummaryGap,
  tcgplayerSaleKey,
  type TcgplayerOrderObservation,
  type TcgplayerOrderRecord,
  type TcgplayerPullSummary,
  type TcgplayerSaleLine,
} from "../domain/contracts";
import {
  absorbedLineFacts,
  classifySaleAbsorption,
  classifyStockCount,
  orderLevelOutcomes,
  saleLineStep,
  type SaleAbsorptionClass,
} from "../domain/absorption";
import { readSaleAbsorption } from "../read-model/absorption";
import { readLineCards, resolveCardTarget } from "../read-model/line-cards";
import { readSellerOrderAnswer } from "../read-model/orders-to-check";
import { resolveTcgplayerOrderSaleTarget } from "../../reconciliation/read-model/sale-target";
import { findSoldCard, releaseLineCards } from "./sold-card";

type Dependencies = Readonly<{
  db: PgTransactionalPool;
  readAdmittedConnectorInboundEvents: ConnectorTransportServices["readAdmittedConnectorInboundEvents"];
  channelSaleRecorder: RecordExternalChannelSale;
  channelSaleCanceller: ChannelSaleCanceller;
  channelSaleHolds: ChannelSaleHolds;
  /** When Inventory last counted an item's stock; absent, every sale is taken out of it. */
  readStockCount?: ChannelSkuReadPort["stockCount"];
  backdatingAttentionAfterMs: () => Promise<number>;
}>;
type Observation = {
  provider_event_id: string;
  account_id: string;
  record: TcgplayerOrderRecord | null;
  state: string;
  revision: string;
  received_at: Date | string;
  sequence: string;
  line_outcomes: readonly LineOutcome[];
  sale_started: readonly string[];
  sale_targets: readonly SaleTarget[];
};
type SaleTarget = Readonly<{
  identity: string;
  inventoryItemId: string;
  storageLocationId: string;
  /** Absent when an earlier release began recording the line. */
  listingId?: string;
}>;
type LineOutcome = Readonly<{
  identity: string;
  state: "sale" | "gap";
  reason: ChannelOrderAttentionReason | null;
  detail: string | null;
}>;
/**
 * How an order-history observation is interpreted. `superseded`: a later read of the order
 * exists, so this one only finishes the lines it began recording. `recorded`: the lines other
 * observations of the order hold a sale for or began recording. `changed`: the order started
 * recording from a read whose lines differ from this one, so this one records no new sale.
 * `absorbed`: what the connection's cutoff allows right now.
 */
type HistoryRule = Readonly<{
  superseded: boolean;
  recorded: ReadonlySet<string>;
  changed: boolean;
  absorbed: SaleAbsorptionClass;
}>;
// One order is read through at most this many other observations. Past it, an order-history read
// records nothing new instead of guessing what the unread observations recorded.
const orderObservationBound = 100;
// A connection's pass ends after this many reads that failed, so that an unreachable Inventory is not asked for all.
const failuresPerPass = 5;
export type TcgplayerOrderServices = ReturnType<typeof createTcgplayerOrderRuntime>;

export function createTcgplayerOrderRuntime(deps: Dependencies) {
  async function interpretConnection(connectionId: string): Promise<number> {
    const connection = await deps.db.query<{ account_id: string }>(
      `SELECT account_id FROM channel_connections WHERE connection_id=$1 AND provider_key='tcgplayer'`,
      [connectionId],
    );
    const accountId = connection.rows[0]?.account_id;
    if (!accountId) return 0;
    // Scheduler progress is separate from observation, sale, receipt and attention effects.
    // Even an inert connection rotates out of the bounded due-connection window.
    await deps.db.query(
      `INSERT INTO channel_order_consumer (connection_id,last_scanned_at) VALUES ($1,clock_timestamp())
      ON CONFLICT (connection_id) DO UPDATE SET last_scanned_at=EXCLUDED.last_scanned_at`,
      [connectionId],
    );
    const progress = await deps.db.query<{ cursor: string | null }>(
      `SELECT cursor FROM channel_order_consumer WHERE connection_id=$1`,
      [connectionId],
    );
    const cursor = progress.rows[0]?.cursor ?? null;
    const page = await deps.readAdmittedConnectorInboundEvents({
      connectionId,
      inboundKind: "order",
      limit: 100,
      ...(cursor === null ? {} : { after: cursor }),
    });
    if (page.completeness.kind !== "complete") return 0;
    const work = await deps.db.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM channel_order_observations
      WHERE connection_id=$1 AND (state IN ('pending','processing','gap') OR provider_event_id=ANY($2::text[]))`,
      [connectionId, page.events.map((event) => event.providerEventId)],
    );
    const unfinished = await deps.db.query(
      `SELECT 1 FROM channel_order_observations WHERE connection_id=$1
      AND state IN ('pending','processing','gap') LIMIT 1`,
      [connectionId],
    );
    if (
      Number(work.rows[0]?.count) === page.events.length &&
      unfinished.rows.length === 0 &&
      page.nextCursor === cursor
    )
      return 0;
    const owner = randomUUID();
    const claim = await deps.db.query<{ revision: string; cursor: string | null }>(
      `INSERT INTO channel_order_consumer (connection_id,owner,lease_until,revision)
       VALUES ($1,$2,clock_timestamp()+interval '2 minutes',1)
       ON CONFLICT (connection_id) DO UPDATE SET owner=$2,lease_until=clock_timestamp()+interval '2 minutes',
         revision=channel_order_consumer.revision+1
       WHERE channel_order_consumer.lease_until IS NULL OR channel_order_consumer.lease_until<clock_timestamp()
       RETURNING revision::text,cursor`,
      [connectionId, owner],
    );
    const claimed = claim.rows[0];
    if (!claimed) return 0;
    const fenced = async <T>(run: (db: PgQueryable) => Promise<T>): Promise<T> =>
      withPgTransaction(deps.db, async (db) => {
        const lock = await db.query(
          `SELECT 1 FROM channel_order_consumer WHERE connection_id=$1 AND owner=$2
        AND revision=$3 AND lease_until>clock_timestamp() FOR UPDATE`,
          [connectionId, owner, claimed.revision],
        );
        if (lock.rows.length !== 1) throw new Error("tcgplayer-order-claim-lost");
        return run(db);
      });
    try {
      if (claimed.cursor !== cursor) return 0;
      await fenced(async (db) => {
        for (const event of page.events) {
          // Retained facts are authoritative for retries after payload expiry. Never replace them.
          const exists = await db.query(`SELECT 1 FROM channel_order_observations WHERE provider_event_id=$1`, [
            event.providerEventId,
          ]);
          if (exists.rows.length) continue;
          let record: TcgplayerOrderRecord | null = null;
          let state = event.content.state === "expired" ? "expired" : "invalid";
          if (event.content.state === "available") {
            try {
              const payload = event.content.payload;
              if (!("records" in payload) || payload.records.length !== 1) throw new Error("one-record-required");
              const candidate = payload.records[0];
              assertTcgplayerOrderRecord(candidate);
              if ((await composeTcgplayerOrderInbound(candidate)).externalReference !== event.externalReference)
                throw new Error("reference-mismatch");
              // The history class is composed by Channels from settled details, never admitted.
              if (isHistoryAbsorptionPull(candidate.pullId)) throw new Error("history-pull-reserved");
              const canary = canaryPageClaim(candidate.pullId);
              if (canary !== null) {
                const admitted = await db.query(
                  `SELECT 1 FROM channel_ready_to_ship_canaries
                   WHERE page_claim=$1 AND connection_id=$2 AND $3=ANY(admitted)`,
                  [canary, connectionId, event.externalReference],
                );
                if (candidate.kind !== "order" || !admitted.rows.length) throw new Error("canary-membership-missing");
              }
              record = candidate;
              state = "pending";
            } catch {
              /* Only a safe invalid marker is retained; no raw payload or exception text. */
            }
          }
          await db.query(
            `INSERT INTO channel_order_observations
            (provider_event_id,connection_id,account_id,sequence,pull_id,order_reference,record,state,gap_reason,received_at)
            VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10) ON CONFLICT DO NOTHING`,
            [
              event.providerEventId,
              connectionId,
              accountId,
              event.sequence,
              record?.pullId ?? null,
              record?.kind === "order" ? record.orderNumber : null,
              record ? JSON.stringify(record) : null,
              state,
              record ? null : state === "expired" ? "content-expired" : "invalid-record",
              event.receivedAt,
            ],
          );
        }
        await db.query(
          `UPDATE channel_order_consumer SET cursor=$4,last_scanned_at=clock_timestamp()
          WHERE connection_id=$1 AND owner=$2 AND revision=$3`,
          [connectionId, owner, claimed.revision, page.nextCursor],
        );
      });
      // A read that failed stays 'processing' and goes behind the others. The later reads of its order go with it,
      // because an order's first read is its sale. Every fifth place is kept for these, so that a seller with new
      // orders in every pass has them tried again too.
      // `sequence` alone would name the text the query returns, and text puts 100 before 99.
      const pending = await deps.db.query<Observation>(
        `SELECT provider_event_id,account_id,record,state,revision::text,received_at,sequence::text,line_outcomes,
          sale_started,sale_targets
        FROM channel_order_observations
        JOIN (SELECT turn_id,failed,row_number() OVER (PARTITION BY failed IS NULL ORDER BY failed,attempted_at,sequence)
              *CASE WHEN failed IS NULL THEN 1 ELSE 5 END AS place
          FROM (SELECT provider_event_id AS turn_id,attempted_at,sequence,
              max(failed_at) FILTER (WHERE state='processing')
                OVER (PARTITION BY COALESCE(order_reference,provider_event_id) ORDER BY sequence) AS failed
            FROM channel_order_observations
            WHERE connection_id=$1 AND state IN ('pending','processing','gap')) AS waiting
          ORDER BY place,failed LIMIT 100) AS turns ON turn_id=provider_event_id
        ORDER BY failed NULLS FIRST,attempted_at,channel_order_observations.sequence`,
        [connectionId],
      );
      const threshold = await deps.backdatingAttentionAfterMs();
      const interpret = async (observation: Observation & { record: TcgplayerOrderRecord }) => {
        await fenced(async (db) => {
          await db.query(
            `UPDATE channel_order_observations SET state='processing',revision=revision+1
            WHERE provider_event_id=$1 AND revision=$2`,
            [observation.provider_event_id, observation.revision],
          );
        });
        const now = new Date().toISOString();
        const history =
          observation.record.kind === "order" && isHistoryAbsorptionPull(observation.record.pullId)
            ? await readHistoryRule(deps.db, connectionId, accountId, observation, observation.record)
            : null;
        const outcomes =
          observation.record.kind !== "order"
            ? []
            : await interpretOrder(
                deps,
                connectionId,
                accountId,
                observation,
                observation.record,
                now,
                threshold,
                fenced,
                history,
              );
        await fenced(async (db) => {
          const { record } = observation;
          await db.query(
            `UPDATE channel_order_observations SET state=$2,line_outcomes=$3::jsonb,
            attempted_at=$4,revision=revision+1 WHERE provider_event_id=$1 AND revision=$5`,
            [
              observation.provider_event_id,
              outcomes.some((line) => line.state === "gap") ? "gap" : "completed",
              JSON.stringify(outcomes),
              now,
              Number(observation.revision) + 1,
            ],
          );
          if (record.kind === "order")
            await reconcileOrderAttention(db, accountId, connectionId, record.orderNumber, now);
          if (canaryPageClaim(record.pullId) === null && !isHistoryAbsorptionPull(record.pullId))
            await reconcilePull(db, connectionId, record.pullId);
        });
      };
      const failures: unknown[] = [];
      const failedOrders = new Set<string>();
      for (const observation of pending.rows) {
        const { record } = observation;
        if (!record) continue;
        const orderNumber = record.kind === "order" ? record.orderNumber : null;
        if (orderNumber !== null && failedOrders.has(orderNumber)) continue;
        try {
          await interpret({ ...observation, record });
        } catch (error) {
          failures.push(error);
          // Leaves out the message, which can name an order.
          const code = (error as Readonly<{ code?: unknown }> | null)?.code;
          console.warn("[channels] a TCGplayer order could not be interpreted", {
            connectionId,
            providerEventId: observation.provider_event_id,
            errorName: error instanceof Error ? error.name : "unknown",
            errorCode: typeof code === "string" && /^[\w-]{1,64}$/.test(code) ? code : null,
          });
          try {
            await fenced((db) =>
              db.query(`UPDATE channel_order_observations SET failed_at=clock_timestamp() WHERE provider_event_id=$1`, [
                observation.provider_event_id,
              ]),
            );
          } catch {
            // Another worker has the connection, or Channels' own database does not answer.
            break;
          }
          if (orderNumber !== null) failedOrders.add(orderNumber);
          if (failures.length === failuresPerPass) break;
        }
      }
      if (failures.length) throw failures[0];
      return pending.rows.length;
    } finally {
      await deps.db.query(
        `UPDATE channel_order_consumer SET owner=NULL,lease_until=NULL
        WHERE connection_id=$1 AND owner=$2 AND revision=$3`,
        [connectionId, owner, claimed.revision],
      );
    }
  }
  return {
    /** An order that fails never keeps the others waiting; the pass still fails, so it is reported. */
    interpretConnection,
    async interpretDueConnections() {
      const failures: unknown[] = [];
      const connections = await deps.db.query<{ connection_id: string }>(`SELECT connection.connection_id
        FROM channel_connections AS connection LEFT JOIN channel_order_consumer AS consumer USING (connection_id)
        WHERE connection.provider_key='tcgplayer'
        ORDER BY consumer.last_scanned_at NULLS FIRST,connection.connection_id LIMIT 20`);
      let count = 0;
      for (const row of connections.rows)
        try {
          count += await interpretConnection(row.connection_id);
        } catch (error) {
          failures.push(error);
        }
      if (failures.length) throw failures[0];
      return count;
    },
  };
}

async function readHistoryRule(
  db: PgQueryable,
  connectionId: string,
  accountId: string,
  observation: Observation,
  order: TcgplayerOrderObservation,
): Promise<HistoryRule> {
  const others = await db.query<{
    pull_id: string | null;
    sequence: string;
    record: TcgplayerOrderRecord | null;
    line_outcomes: readonly LineOutcome[];
    sale_started: readonly string[];
  }>(
    `SELECT pull_id,sequence::text,record,line_outcomes,sale_started FROM channel_order_observations
     WHERE account_id=$1 AND connection_id=$2 AND order_reference=$3 AND provider_event_id<>$4
     ORDER BY (pull_id=$5) DESC NULLS LAST,channel_order_observations.sequence DESC LIMIT $6`,
    [
      accountId,
      connectionId,
      order.orderNumber,
      observation.provider_event_id,
      historyAbsorptionPullId,
      orderObservationBound + 1,
    ],
  );
  const sold = (row: (typeof others.rows)[number]) =>
    row.line_outcomes.flatMap((line) => (line.state === "sale" && line.identity !== "order" ? [line.identity] : []));
  const facts = absorbedLineFacts(order);
  return {
    superseded: others.rows.some(
      (row) => isHistoryAbsorptionPull(row.pull_id) && BigInt(row.sequence) > BigInt(observation.sequence),
    ),
    recorded: new Set(others.rows.flatMap((row) => [...sold(row), ...row.sale_started])),
    // The reads an order started recording from: any observation that began a sale line, and an
    // admitted pull record holding one, which may predate the started mark. An order-history read
    // that only found a line already recorded is not one: the read it agreed with is.
    changed:
      others.rows.length > orderObservationBound ||
      others.rows.some(
        (row) =>
          (row.sale_started.length > 0 || (!isHistoryAbsorptionPull(row.pull_id) && sold(row).length > 0)) &&
          (row.record?.kind !== "order" || absorbedLineFacts(row.record) !== facts),
      ),
    absorbed: classifySaleAbsorption(await readSaleAbsorption(db, connectionId), order.soldAt),
  };
}

/**
 * What the order's reads say about its cancellation. `told`: a read that said so was interpreted before, which told
 * Inventory about every sale begun by then. `started`: each line any read began recording, once. An unchanged order is
 * stored again with every pull, so the reads are summed up where they are and never cut off.
 */
async function readCancellation(db: PgQueryable, accountId: string, connectionId: string, orderNumber: string) {
  const { rows } = await db.query<{ cancelled: boolean; told: boolean; started: readonly TcgplayerSaleLine[] }>(
    `WITH reads AS (
       SELECT record->'cancelled'='true'::jsonb AS cancelled,
         line_outcomes @> '[{"reason":"tcgplayer-order-cancelled"}]' AS told,
         CASE WHEN sale_started<>'[]'::jsonb THEN record->'lines' END AS lines,sale_started
       FROM channel_order_observations WHERE account_id=$1 AND connection_id=$2 AND order_reference=$3
         AND (record->'cancelled'='true'::jsonb OR sale_started<>'[]'::jsonb))
     SELECT COALESCE(bool_or(cancelled),false) AS cancelled,COALESCE(bool_or(told),false) AS told,
       (SELECT COALESCE(jsonb_agg(begun.line),'[]') FROM (
          SELECT DISTINCT ON (identity) line FROM reads,jsonb_array_elements_text(sale_started) AS identity,
            jsonb_array_elements(lines) AS line
          WHERE identity::jsonb=jsonb_build_array(line->'productId',line->'skuId') ORDER BY identity) AS begun) AS started
     FROM reads`,
    [accountId, connectionId, orderNumber],
  );
  return rows[0]!;
}
async function interpretOrder(
  deps: Dependencies,
  connectionId: string,
  accountId: string,
  observation: Pick<Observation, "provider_event_id" | "line_outcomes" | "sale_started" | "sale_targets">,
  order: TcgplayerOrderObservation,
  now: string,
  threshold: number,
  fenced: <T>(run: (db: PgQueryable) => Promise<T>) => Promise<T>,
  history: HistoryRule | null,
): Promise<readonly LineOutcome[]> {
  const outcomes: LineOutcome[] = [];
  const ambiguous = ambiguousLineIndexes(order);
  // Only what a superseded read already recorded stays, and its other gaps belong to the later
  // read. A line it began recording is still finished, because Inventory may already hold it.
  const superseded = history?.superseded ?? false;
  const kept = superseded ? observation.line_outcomes.filter((line) => line.state === "sale") : [];
  const started = new Set(observation.sale_started);
  // Read after the order was marked as processing: an answer given since then was refused as busy.
  const seller = await readSellerOrderAnswer(deps.db, connectionId, order.orderNumber);
  const absorbed = history ? (seller.record ? "sale" : history.absorbed) : null;
  const cancellation = await readCancellation(deps.db, accountId, connectionId, order.orderNumber);
  // Before anything says the read is done, so a stop in between only tells Inventory again.
  if (order.cancelled && !cancellation.told)
    for (const line of cancellation.started)
      await deps.channelSaleCanceller({
        accountId,
        saleKey: tcgplayerSaleKey(accountId, connectionId, order.orderNumber, line),
      });
  const scope = { accountId, connectionId, orderNumber: order.orderNumber };
  let cards = await readLineCards(deps.db, scope);
  const begun = new Set(cancellation.started.map((line) => JSON.stringify([line.productId, line.skuId])));
  const giveBack = (
    line: Pick<TcgplayerSaleLine, "productId" | "skuId">,
    because: "another-item-sold" | "order-cancelled",
    outcome: Readonly<{ recordedOn?: string; gone?: boolean }> = {},
  ) => releaseLineCards(deps, fenced, scope, line, cards, because, outcome);
  const releasing = cards.filter((card) => card.state === "releasing");
  if (releasing.length) {
    for (const identity of new Set(releasing.map((card) => card.lineIdentity))) {
      const [productId, skuId] = JSON.parse(identity) as [string, string];
      const because = cancellation.cancelled ? "order-cancelled" : "another-item-sold";
      await releaseLineCards(deps, fenced, scope, { productId, skuId }, releasing, because);
    }
    cards = await readLineCards(deps.db, scope);
  }
  if (cards.length) {
    const shown = new Set(order.lines.map((line) => JSON.stringify([line.productId, line.skuId])));
    // Nobody will say which card a line was once the order is cancelled, settled by hand or without that line.
    for (const identity of new Set(cards.map((card) => card.lineIdentity)))
      if (!begun.has(identity) && (cancellation.cancelled || seller.leave || (!superseded && !shown.has(identity)))) {
        const [productId, skuId] = JSON.parse(identity) as [string, string];
        await giveBack({ productId, skuId }, cancellation.cancelled ? "order-cancelled" : "another-item-sold", {
          gone: true,
        });
      }
  }
  if (!superseded && !order.lines.length && !order.cancelled)
    return seller.leave
      ? []
      : [{ identity: "order", state: "gap", reason: "tcgplayer-order-identity-ambiguous", detail: null }];
  // A sale the seller just asked to record needs no second look for being late.
  const backdated = !seller.record && Date.parse(now) - Date.parse(order.soldAt) >= threshold;
  let recordedLines = history?.recorded.size ?? 0;
  let leftLines = 0;
  let unsureLines = 0;
  const identities = new Set<string>();
  for (const [index, line] of order.lines.entries()) {
    const identity = JSON.stringify([line.productId, line.skuId]);
    identities.add(identity);
    if (superseded && (!started.has(identity) || kept.some((outcome) => outcome.identity === identity))) continue;
    const saleKey = ambiguous.has(index) ? null : tcgplayerSaleKey(accountId, connectionId, order.orderNumber, line);
    const fingerprint = saleKey ? channelSaleFingerprint(saleKey) : null;
    const soldAt = new Date(order.soldAt).toISOString();
    const factsFingerprint = hashChannelDesiredState({ ...line, soldAt, currencyCode: "USD" });
    const prior = fingerprint
      ? await deps.db.query<{
          facts_fingerprint: string;
          backdated: boolean;
        }>(
          `SELECT facts_fingerprint,backdated FROM channel_order_lines WHERE connection_id=$1 AND sale_key_fingerprint=$2`,
          [connectionId, fingerprint],
        )
      : null;
    const step = saleLineStep({
      ambiguous: saleKey === null,
      cancelled: order.cancelled,
      recordedFactsMatch: prior?.rows.length ? prior.rows[0]!.facts_fingerprint === factsFingerprint : null,
      absorbed,
      rereadChanged: history?.changed ?? false,
      started: started.has(identity),
    });
    // The seller settled this line's stock by hand. No attempt to record it is unfinished, because
    // an order being interpreted takes no answer.
    if (seller.leave && step !== "recorded" && step !== "changed") continue;
    if (step === "identity-gap") {
      outcomes.push({ identity, state: "gap", reason: "tcgplayer-order-identity-ambiguous", detail: null });
      continue;
    }
    if (step === "recorded" || step === "changed") {
      recordedLines += 1;
      outcomes.push(
        step === "recorded"
          ? { identity, state: "sale", reason: prior!.rows[0]!.backdated ? "backdated-sale" : null, detail: null }
          : { identity, state: "gap", reason: "tcgplayer-order-recording-refused", detail: null },
      );
      continue;
    }
    if (step === "refused") {
      outcomes.push({ identity, state: "gap", reason: "tcgplayer-order-recording-refused", detail: null });
      continue;
    }
    if (step === "leave" || saleKey === null || fingerprint === null) {
      if (!order.cancelled) leftLines += 1;
      if (step === "leave")
        await giveBack(line, order.cancelled ? "order-cancelled" : "another-item-sold", { gone: true });
      continue;
    }
    // Inventory may already hold a sale an earlier attempt sent, so it is finished on that item
    // whatever the listing is linked to now.
    const sentTo = observation.sale_targets.find((sent) => sent.identity === identity);
    const sold = sentTo
      ? null
      : await findSoldCard(deps, fenced, scope, { ...line, skuId: line.skuId! }, soldAt, cards, cancellation.cancelled);
    if (sold?.kind === "cancelled") continue;
    if (sold?.kind === "unclear") {
      outcomes.push({ identity, state: "gap", reason: "tcgplayer-order-card-unclear", detail: null });
      continue;
    }
    const target = sentTo
      ? { kind: "mapped" as const, ...sentTo }
      : sold?.kind === "card"
        ? await resolveCardTarget(deps.db, scope, sold.card)
        : await resolveTcgplayerOrderSaleTarget(deps.db, { accountId, connectionId, skuId: line.skuId!, soldAt });
    if (target.kind === "unmappable") {
      outcomes.push({ identity, state: "gap", reason: "tcgplayer-order-unmapped", detail: target.reason });
      continue;
    }
    if (!started.has(identity) && deps.readStockCount) {
      // An order can wait a long time for its item to be linked, and stock may be counted meanwhile.
      const count = await deps.readStockCount({ accountId, inventoryItemId: target.inventoryItemId });
      if (count === null) {
        outcomes.push({ identity, state: "gap", reason: null, detail: null });
        continue;
      }
      const counted = classifyStockCount(count, order.soldAt);
      if (counted === "in-count") {
        await giveBack(line, "another-item-sold");
        continue;
      }
      if (counted === "unsure" && !seller.record && !(sold?.kind === "card" && sold.card.bySeller)) {
        unsureLines += 1;
        continue;
      }
    }
    if (!sentTo) {
      // Inventory commits the sale in its own database. The mark is committed first, so a later
      // read of the order is compared with this one even if this attempt stops before its rows.
      await fenced(async (db) => {
        await db.query(
          `UPDATE channel_order_observations SET sale_targets=sale_targets||$3::jsonb,
            sale_started=CASE WHEN sale_started @> to_jsonb($2::text) THEN sale_started
              ELSE sale_started||to_jsonb($2::text) END
          WHERE provider_event_id=$1`,
          [
            observation.provider_event_id,
            identity,
            JSON.stringify([
              {
                identity,
                inventoryItemId: target.inventoryItemId,
                storageLocationId: target.storageLocationId,
                listingId: target.listingId,
              },
            ]),
          ],
        );
      });
      started.add(identity);
    }
    const result = await recordMappedChannelSale(deps.channelSaleRecorder, {
      accountId,
      inventoryItemId: target.inventoryItemId,
      ...(target.listingId === undefined ? {} : { listingId: target.listingId }),
      storageLocationId: target.storageLocationId,
      saleKey,
      requestedQuantity: line.quantity,
      unitPriceAmount: line.unitPriceAmount,
      currencyCode: "USD",
      soldAt,
      connectionAuditReference: connectionId,
    });
    if (!("status" in result)) {
      outcomes.push({ identity, state: "gap", reason: "tcgplayer-order-recording-refused", detail: null });
      continue;
    }
    await giveBack(line, "another-item-sold", { recordedOn: target.inventoryItemId });
    // An earlier read of the order can be the last to finish, after the one that says it was cancelled.
    if (cancellation.cancelled) await deps.channelSaleCanceller({ accountId, saleKey });
    await fenced(async (db) => {
      await db.query(
        `INSERT INTO channel_order_lines (connection_id,sale_key_fingerprint,facts_fingerprint,committed_sale,backdated)
        VALUES ($1,$2,$3,$4::jsonb,$5) ON CONFLICT DO NOTHING`,
        [connectionId, fingerprint, factsFingerprint, JSON.stringify(result.sale), backdated],
      );
      await rememberRecordedSale(db, connectionId, fingerprint, now);
    });
    recordedLines += 1;
    outcomes.push({
      identity,
      state: "sale",
      reason: backdated ? "backdated-sale" : null,
      detail: null,
    });
  }
  if (superseded) return [...kept, ...outcomes];
  // An issue the seller answered is settled, so it neither opens again nor keeps the order waiting.
  return [
    ...orderLevelOutcomes({
      cancelled: order.cancelled,
      lineCount: order.lines.length,
      recordedLines,
      leftLines,
      unsureLines,
      settledBySeller: seller.leave,
      recordedLineMissing: [...(history?.recorded ?? [])].some((identity) => !identities.has(identity)),
      rereadChanged: history?.changed ?? false,
      absorbed,
    }).map((outcome) => ({ identity: "order", detail: null, ...outcome })),
    ...outcomes,
  ].filter(({ state, reason }) => state !== "gap" || reason === null || !seller.answered.has(reason));
}

async function reconcilePull(db: PgQueryable, connectionId: string, pullId: string) {
  const existing = await db.query(
    `SELECT 1 FROM channel_order_pulls WHERE connection_id=$1 AND pull_id=$2 AND state='complete'`,
    [connectionId, pullId],
  );
  if (existing.rows.length) return;
  const summaries = await db.query<{ record: TcgplayerPullSummary }>(
    `SELECT record FROM channel_order_observations WHERE connection_id=$1 AND pull_id=$2 AND record->>'kind'='summary' ORDER BY sequence LIMIT 2`,
    [connectionId, pullId],
  );
  const totals = await db.query<{
    orders: string;
    unique_orders: string;
    lines: string;
    sales: string;
    gaps: string;
    pending: boolean;
  }>(
    `SELECT count(*)::text AS orders,count(DISTINCT order_reference)::text AS unique_orders,
      COALESCE(sum(jsonb_array_length(record->'lines')),0)::text AS lines,
      COALESCE(sum((SELECT count(*) FROM jsonb_array_elements(line_outcomes) AS line WHERE line->>'state'='sale' AND line->>'identity'<>'order')),0)::text AS sales,
      COALESCE(sum((SELECT count(*) FROM jsonb_array_elements(line_outcomes) AS line WHERE line->>'state'='gap')),0)::text AS gaps,
      COALESCE(bool_or(state<>'completed'),false) AS pending
     FROM channel_order_observations WHERE connection_id=$1 AND pull_id=$2 AND record->>'kind'='order'`,
    [connectionId, pullId],
  );
  const total = totals.rows[0]!;
  const summary = summaries.rows[0]?.record;
  const orderCount = Number(total.unique_orders);
  const lines = Number(total.lines),
    sales = Number(total.sales),
    gaps = Number(total.gaps);
  const reason = !summary
    ? "summary-missing"
    : summaries.rows.length !== 1
      ? "summary-conflict"
      : (pullSummaryGap(summary) ??
        (orderCount !== Number(total.orders)
          ? "order-repeated"
          : orderCount !== summary.totalOrders
            ? "detail-missing"
            : total.pending
              ? "interpretation-pending"
              : gaps
                ? "line-gaps"
                : null));
  const state = reason === null ? "complete" : "unknown";
  await db.query(
    `INSERT INTO channel_order_pulls (connection_id,pull_id,state,gap_reason,order_count,line_count,sale_count,gap_count)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (connection_id,pull_id) DO UPDATE SET state=$3,gap_reason=$4,
      order_count=$5,line_count=$6,sale_count=$7,gap_count=$8,revision=channel_order_pulls.revision+1
    WHERE (channel_order_pulls.state,channel_order_pulls.gap_reason,channel_order_pulls.order_count,
      channel_order_pulls.line_count,channel_order_pulls.sale_count,channel_order_pulls.gap_count)
      IS DISTINCT FROM ($3::text,$4::text,$5::int,$6::int,$7::int,$8::int)`,
    [connectionId, pullId, state, reason, orderCount, lines, sales, gaps],
  );
}
