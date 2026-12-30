import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthenticatedApiEnv } from "@chase-sets/auth-context";
import {
  composeModuleSchemaSql,
  createProjectionAwarePool,
  createSubscriptionRunner,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { EventStore } from "@chase-sets/event-core/event-store";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import { realtimeOutboxSchemaSql } from "@chase-sets/platform-runtime/realtime";
import { createId } from "@chase-sets/primitives/typed-ids";
import { createSettlementPayoutReviewHoldPort } from "../../settlement/features/wallets/api/payout-review-hold-port";
import { createPayoutReviewHoldRuntime } from "../../settlement/features/wallets/api/payout-review-hold-runtime";
import { createReportedContentRoutes } from "../features/reported-content/api/http";
import { createReportedContentRuntime } from "../features/reported-content/api/runtime";
import { reportedContentSchemaSql } from "../features/reported-content/read-model/schema";
import { createRiskAlertRoutes } from "../features/risk-alerts/api/http";
import { createRiskAlertRuntime } from "../features/risk-alerts/api/runtime";
import { riskAlertsSchemaSql } from "../features/risk-alerts/read-model/schema";
import { module as platformOperations } from "../index";

const baseUrl = process.env.TEST_DATABASE_URL;
if (!baseUrl && process.env.CI) throw new Error("TEST_DATABASE_URL is required for operator action DB proof.");
const describeDb = baseUrl ? describe : describe.skip;

const operator = createId("usr");
const seller = createId("acc");
const listing = createId("lst");
const context = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: operator, forAccountId: createId("acc") },
};
const reused =
  "Another action was already saved from this page. Check what was saved, then choose again if you still want this one.";
const outdated =
  "Someone took another action on this after you opened the page. Read the latest action, then choose again if you still want this one.";

const actions = [
  {
    name: "a risk alert's payout review",
    prefix: "raa",
    path: "/risk-alerts/ral_1/actions",
    streamId: "platform-operations.risk-alert-ral_1",
    body: { action: "request-manual-payout-review", note: "Chargeback spike" },
    otherAction: "acknowledge",
    recorded: ["platform-operations.risk-alert.action-recorded"],
    holds: 1,
    // The hold is placed before the action is recorded, so the action is recorded all the same.
    overtaken: 200,
    projection: "risk-alert-queue-projection",
    shown: "SELECT last_action_at::text AS at FROM platform_operations_risk_alert_queue_pages",
    // Its queue shows the action that comes last in the stream, whatever its time.
    clocks: { shows: 1, first: 409 },
  },
  {
    name: "a reported listing's removal",
    prefix: "rca",
    path: `/reported-content/listing/${listing}/actions`,
    streamId: `platform-operations.reported-content-listing-${listing}`,
    body: { action: "unlist", note: "Counterfeit" },
    otherAction: "dismiss",
    recorded: [
      "platform-operations.reported-content.action-recorded",
      "platform-operations.reported-content.listing-removal-directed",
    ],
    holds: 0,
    overtaken: 409,
    projection: "reported-content-queue-projection",
    shown: "SELECT last_action_at::text AS at FROM platform_operations_reported_content_queue_pages",
    // Its queue shows the action that is latest in time, wherever it is in the stream.
    clocks: { shows: 0, first: 500 },
  },
] as const;

describeDb.each(actions)("an operator action sent more than once: $name", (action) => {
  let pools: ReturnType<typeof createMultiContextTestPools<"platform-operations" | "settlement">>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(
      baseUrl!,
      ["platform-operations", "settlement"],
      "operator_action_once",
    );
    await ensureMultiContextTestDatabases(baseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await pools.settlement.query(composeModuleSchemaSql({ schemaSql: "" }));
    const db = pools["platform-operations"];
    await db.query(
      composeModuleSchemaSql({
        schemaSql: [reportedContentSchemaSql, riskAlertsSchemaSql, realtimeOutboxSchemaSql].join("\n\n"),
      }),
    );
    await db.query(
      `INSERT INTO platform_operations_reported_content_queue_pages
       (target_type, target_id, status, report_count, first_reported_at, last_reported_at, updated_at)
       VALUES ('listing', $1, 'needs-review', 1, now(), now(), now())`,
      [listing],
    );
    await raiseAlert();
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  const raiseAlert = () =>
    pools["platform-operations"].query(
      `INSERT INTO platform_operations_risk_alert_queue_pages
       (alert_id, account_id, alert_kind, status, severity, manual_payout_review_candidate,
        first_triggered_at, last_triggered_at, updated_at)
       VALUES ('ral_1', $1, 'chargeback-velocity', 'needs-review', 'high', true, now(), now(), now())`,
      [seller],
    );

  /** The queue reads the actions recorded since it last did, as the worker has it do. */
  async function readIntoQueue() {
    const db = pools["platform-operations"];
    const services = platformOperations.createServices(createProjectionAwarePool(db), {});
    const subscription = platformOperations.buildSubscriptions!(services).find(
      ({ projectionName, sourceContextName }) =>
        projectionName === action.projection && sourceContextName === "platform-operations",
    )!;
    await createSubscriptionRunner("platform-operations", db, db, subscription).runOnce();
  }
  /** When the action the queue shows as the latest was recorded, as a page reads it. */
  const shown = async () => (await pools["platform-operations"].query<{ at: string | null }>(action.shown)).rows[0]!.at;
  /** Records an action at each of `times`, by servers whose clocks say so. */
  async function recordAt(times: readonly string[]) {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      for (const now of times) {
        vi.setSystemTime(now);
        expect((await desk()(null, { action: action.otherAction })).status).toBe(200);
      }
    } finally {
      vi.useRealTimers();
    }
    expect((await recorded()).map((event) => event.payload.recordedAt)).toEqual(times);
  }
  /** 409 when a page that shows `seen` is refused, 500 when its action reaches the store, which is down. */
  const asked = async (seen: string) =>
    (
      await desk({ append: () => async () => Promise.reject(new Error("reached the store")) })(
        createId(action.prefix),
        { action: action.otherAction },
        seen,
      )
    ).status;

  const holds = () =>
    createPayoutReviewHoldRuntime({
      eventStore: createPostgresEventStore({ pool: pools.settlement }),
      operatorAccounts: { listAccountIdsForUser: async () => [context.audit.forAccountId] },
    });

  /** The two routes as `userId`, with `append` between them and the event store when given. */
  function desk({
    userId = operator,
    append,
  }: Readonly<{
    userId?: typeof operator;
    append?: (commit: EventStore["appendToStream"]) => EventStore["appendToStream"];
  }> = {}) {
    const db = pools["platform-operations"];
    const store = createPostgresEventStore({ pool: db });
    const commit: EventStore["appendToStream"] = (input) => store.appendToStream(input);
    const eventStore: EventStore = { ...store, appendToStream: append ? append(commit) : commit };
    const app = new Hono<AuthenticatedApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", {
        sessionId: createId("ses"),
        tenantId: context.tenantId,
        userId,
        accountId: context.audit.forAccountId,
        membershipId: createId("mbr"),
        roleKey: "platform-admin",
        permissions: ["reported-content.view", "payout-review-holds.manage"],
      } as never);
      c.set("context", context);
      await next();
    });
    const payoutReviewHoldCrossContext = createSettlementPayoutReviewHoldPort(holds);
    app.route(
      "/risk-alerts",
      createRiskAlertRoutes(createRiskAlertRuntime({ db, eventStore, payoutReviewHoldCrossContext })),
    );
    app.route("/reported-content", createReportedContentRoutes(createReportedContentRuntime({ db, eventStore })));
    return async (id: string | null, change: Readonly<Record<string, unknown>> = {}, seen?: string) => {
      const response = await app.request(action.path, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(id === null ? {} : { "Idempotency-Key": id }),
          ...(seen === undefined ? {} : { "If-Match": `"${seen}"` }),
        },
        body: JSON.stringify({ ...action.body, ...change }),
      });
      return { status: response.status, text: await response.text() };
    };
  }

  async function recorded() {
    return (
      await pools["platform-operations"].query<{ event_type: string; payload: Record<string, unknown> }>(
        "SELECT event_type, payload FROM event_store_events WHERE stream_id = $1 ORDER BY stream_version",
        [action.streamId],
      )
    ).rows;
  }
  async function holdsPlaced() {
    return (
      await pools.settlement.query(
        "SELECT event_id FROM event_store_events WHERE event_type = 'settlement.payout-review-hold.placed'",
      )
    ).rows.length;
  }
  const types = async () => (await recorded()).map((event) => event.event_type);
  /** When the latest action was recorded, as the queue's read returns it. */
  async function latest() {
    const actions = (await recorded()).filter((event) => event.event_type.endsWith(".action-recorded"));
    const read = await pools["platform-operations"].query<{ at: string }>("SELECT $1::timestamptz::text AS at", [
      actions.at(-1)!.payload.recordedAt,
    ]);
    return read.rows[0]!.at;
  }

  it("records it once when it is sent again after its answer was lost", async () => {
    const id = createId(action.prefix);
    const lost = desk({
      append: (commit) => async (input) => {
        await commit(input);
        throw new Error("synthetic lost answer");
      },
    });
    expect((await lost(id)).status).toBe(500);
    expect(await types()).toEqual(action.recorded);
    if (action.holds) {
      // Someone ends the hold before the first one asks again: the repeat must not put it back.
      await holds().release(
        { accountId: seller, reason: "Reviewed", source: "operator", sourceReference: "review_1" },
        context,
      );
    }

    const again = await desk()(id);

    expect(again.status, again.text).toBe(200);
    const events = await recorded();
    expect(events.map((event) => event.event_type)).toEqual(action.recorded);
    expect(JSON.parse(again.text)).toEqual({ id, recordedAt: events[0]!.payload.recordedAt });
    expect(events.map((event) => event.payload.actionId)).toEqual(action.recorded.map(() => id));
    expect(await holdsPlaced()).toBe(action.holds);
  });

  it("records it once when it is sent twice at once", async () => {
    const id = createId(action.prefix);
    // Neither first append starts until both requests have reached theirs.
    let waiting = 0;
    let open: () => void = () => undefined;
    const both = new Promise<void>((resolve) => (open = resolve));
    const send = desk({
      append: (commit) => async (input) => {
        waiting += 1;
        if (waiting === 2) open();
        await both;
        return commit(input);
      },
    });

    const answers = await Promise.all([send(id), send(id)]);

    expect(answers.map((answer) => answer.status)).toEqual([200, 200]);
    expect(await types()).toEqual(action.recorded);
    expect(JSON.parse(answers[0]!.text)).toMatchObject({ id });
    expect(answers[1]!.text).toBe(answers[0]!.text);
    expect(await holdsPlaced()).toBe(action.holds);
  });

  it("records two different actions that arrive at once", async () => {
    const ids = [createId(action.prefix), createId(action.prefix)];
    const send = desk();

    const answers = await Promise.all(ids.map((id) => send(id)));

    expect(answers.map((answer) => answer.status)).toEqual([200, 200]);
    expect(new Set((await recorded()).map((event) => event.payload.actionId))).toEqual(new Set(ids));
    expect(await types()).toHaveLength(2 * action.recorded.length);
    expect(await holdsPlaced()).toBe(action.holds);
  });

  it("refuses its id for another action, note or operator, and does not say what was saved", async () => {
    const id = createId(action.prefix);
    expect((await desk()(id)).status).toBe(200);

    for (const answer of [
      await desk()(id, { action: action.otherAction }),
      await desk()(id, { note: "Something else" }),
      await desk()(id, { note: null }),
      await desk({ userId: createId("usr") })(id),
    ]) {
      expect(answer.status).toBe(400);
      expect(JSON.parse(answer.text)).toEqual({
        error: { code: "validation_failed", reason: "action-id-reused", message: reused },
      });
    }
    expect(await types()).toEqual(action.recorded);
    expect(await holdsPlaced()).toBe(action.holds);
  });

  it("records an edited action under the id of one that was never saved", async () => {
    const id = createId(action.prefix);
    const down = desk({ append: () => async () => Promise.reject(new Error("synthetic outage")) });
    expect((await down(id)).status).toBe(500);
    expect(await types()).toEqual([]);

    expect((await desk()(id, { note: "Edited" })).status).toBe(200);

    expect((await recorded())[0]!.payload).toMatchObject({ actionId: id, note: "Edited" });
    expect(await holdsPlaced()).toBe(action.holds);
  });

  it("records each request that carries no id, as a page from before the id sends it", async () => {
    const send = desk();
    const answers = [await send(null), await send(null)];

    expect(answers.map((answer) => answer.status)).toEqual([200, 200]);
    expect(await types()).toEqual([...action.recorded, ...action.recorded]);
    expect(answers[1]!.text).not.toBe(answers[0]!.text);
    expect(await holdsPlaced()).toBe(action.holds);
  });

  it("refuses an id that is not one of its own and writes nothing", async () => {
    const id = createId(action.prefix);
    for (const wrong of [
      "",
      action.prefix,
      `${action.prefix}_1`,
      id.toLowerCase(),
      `${id}, ${id}`,
      createId("evt"),
      createId(action.prefix === "raa" ? "rca" : "raa"),
    ]) {
      const answer = await desk()(wrong);
      expect(answer.status, wrong).toBe(400);
      expect(JSON.parse(answer.text)).toMatchObject({ error: { reason: "invalid-request" } });
    }
    expect(await types()).toEqual([]);
    expect(await holdsPlaced()).toBe(0);
  });

  it("refuses it from a page that has not shown the latest action, and records it from one that has", async () => {
    const colleague = desk({ userId: createId("usr") });
    expect((await colleague(createId(action.prefix), { action: action.otherAction }, "none")).status).toBe(200);
    const first = await latest();

    // With the page's id, and without one: what the page had shown is checked either way.
    for (const id of [createId(action.prefix), null]) {
      const answer = await desk()(id, {}, "none");
      expect(answer.status, answer.text).toBe(409);
      expect(JSON.parse(answer.text)).toEqual({
        error: { code: "action_outdated", reason: "action-outdated", message: outdated },
      });
    }
    expect(await types()).toEqual([action.recorded[0]]);
    expect(await holdsPlaced()).toBe(0);

    const id = createId(action.prefix);
    expect((await desk()(id, {}, first)).status).toBe(200);
    expect(await types()).toEqual([action.recorded[0], ...action.recorded]);
    expect(await holdsPlaced()).toBe(action.holds);

    // A page that showed the first of the two is behind again, but a repeat is answered as saved.
    expect((await colleague(createId(action.prefix), { action: action.otherAction }, first)).status).toBe(409);
    expect((await colleague(createId(action.prefix), { action: action.otherAction }, await latest())).status).toBe(200);
    const again = await desk()(id, {}, first);
    expect(again.status, again.text).toBe(200);
    expect(JSON.parse(again.text)).toMatchObject({ id });
    expect(await types()).toHaveLength(action.recorded.length + 2);
  });

  it("looks again when another action is recorded while it is on its way", async () => {
    const colleague = desk({ userId: createId("usr") });
    let overtaken = false;
    const send = desk({
      append: (commit) => async (input) => {
        if (!overtaken) {
          overtaken = true;
          const other = await colleague(createId(action.prefix), { action: action.otherAction }, "none");
          expect(other.status, other.text).toBe(200);
        }
        return commit(input);
      },
    });

    const answer = await send(createId(action.prefix), {}, "none");

    expect(answer.status, answer.text).toBe(action.overtaken);
    expect(await types()).toEqual([action.recorded[0], ...(action.overtaken === 200 ? action.recorded : [])]);
    expect(await holdsPlaced()).toBe(action.holds);
  });

  it("refuses the lighter action when the heavier one is recorded after its checks and before its append", async () => {
    const colleague = desk({ userId: createId("usr") });
    let appends = 0;
    const send = desk({
      append: (commit) => async (input) => {
        appends += 1;
        if (appends === 1) expect((await colleague(createId(action.prefix), {}, "none")).status).toBe(200);
        return commit(input);
      },
    });

    const answer = await send(createId(action.prefix), { action: action.otherAction }, "none");

    expect(answer.status, answer.text).toBe(409);
    expect(JSON.parse(answer.text)).toMatchObject({ error: { reason: "action-outdated" } });
    // The queue's row was never updated here: only the stream could say so.
    expect(appends).toBe(1);
    expect(await types()).toEqual(action.recorded);
    expect(await holdsPlaced()).toBe(action.holds);
  });

  it("refuses a page that names what it had shown in no way it can read", async () => {
    for (const wrong of ["", "1", "yesterday", "2026-12-28", "*"]) {
      const answer = await desk()(createId(action.prefix), {}, wrong);
      expect(answer.status, wrong).toBe(400);
      expect(JSON.parse(answer.text)).toMatchObject({ error: { reason: "invalid-request" } });
    }
    expect(await types()).toEqual([]);
    expect(await holdsPlaced()).toBe(0);
  });

  it("takes the action its queue shows for the latest when two servers' clocks disagree", async () => {
    const times = ["2026-12-28T12:00:01.000Z", "2026-12-28T12:00:00.000Z"] as const;
    await recordAt(times);
    await readIntoQueue();
    const latest = (await shown())!;
    expect(Date.parse(latest)).toBe(Date.parse(times[action.clocks.shows]));

    expect(await asked(latest)).toBe(500);
    expect(await asked(times[0])).toBe(action.clocks.first);
    expect(await asked(times[1])).toBe(500);
    // No action was recorded at these times: an earlier page is behind, and a later one is not held up.
    expect(await asked("2026-12-28T11:59:59.000Z")).toBe(409);
    expect(await asked("2026-12-28T12:00:02.000Z")).toBe(500);
    expect(await asked("none")).toBe(409);
  });

  it("does not hold up a page that shows the latest of two actions of the same millisecond", async () => {
    await recordAt(["2026-12-28T12:00:00.000Z", "2026-12-28T12:00:00.000Z"]);
    await readIntoQueue();

    expect(await asked((await shown())!)).toBe(500);
  });

  it.runIf(action.prefix === "raa")("does not hold up an alert whose queue lost its action in a replay", async () => {
    const colleague = desk({ userId: createId("usr") });
    expect((await colleague(createId(action.prefix), { action: action.otherAction }, "none")).status).toBe(200);
    // The queue has not read the action yet, so the page that shows none is only behind.
    expect(await shown()).toBeNull();
    expect(await asked("none")).toBe(409);

    // A replay that reads the action before the facts that raise the alert finds no row to put it on.
    await pools["platform-operations"].query("DELETE FROM platform_operations_risk_alert_queue_pages");
    await readIntoQueue();
    await raiseAlert();
    expect(await shown()).toBeNull();
    expect((await desk()(createId(action.prefix), { action: action.otherAction }, "none")).status).toBe(200);

    // The queue shows the next one again, and a page without it is behind before and after that.
    expect(await asked("none")).toBe(409);
    await readIntoQueue();
    expect(await shown()).not.toBeNull();
    expect(await asked("none")).toBe(409);
  });
});
