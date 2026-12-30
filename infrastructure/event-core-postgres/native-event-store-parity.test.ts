import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import {
  EventStreamInvalidHistoryError,
  EventStreamTooLongError,
  readCompleteStream,
} from "@chase-sets/event-core/complete-stream";
import type { AppendToStreamsResult } from "@chase-sets/event-core/event-store";
import type { AppendToStreamInput, StoredEvent } from "@chase-sets/event-core/storage";
import type { JsonObject } from "@chase-sets/primitives/json";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createPostgresEventStore,
  DEFAULT_EVENT_STORE_WAKE_NOTIFICATION_CHANNEL as channel,
  EVENT_STORE_GLOBAL_APPEND_ADVISORY_LOCK_KEY,
  EVENT_STORE_LARGE_EVENT_MAX_PAYLOAD_BYTES,
  EVENT_STORE_MAX_PAYLOAD_BYTES,
  EVENT_STORE_WAKE_NOTIFICATION_MAX_PAYLOAD_BYTES,
  type EventStoreWakeNotificationFailedEvent,
  type EventStoreWakeNotificationPayloadRejectedEvent,
  type PostgresEventStore,
} from "./event-store";
import { createCertificates, startTlsProxy } from "./managed-postgres-tls.test-support";
import { createPgClient, createPgPool } from "./pool";
import { eventCorePostgresSchemaSql } from "./schema";
import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "./types";

/** The user and the database of the disposable cluster. */
const clusterName = "event_store_native_parity";
/** The native side's only login. It owns nothing. */
const role = "event_store_native";
const { EVENT_STORE_NATIVE_PARITY_URL: clusterUrl, EVENT_STORE_NATIVE_PARITY_MARKER: marker } = process.env;
const { EVENT_STORE_NATIVE_PARITY_BINARY: binary, EVENT_STORE_NATIVE_PARITY_PG_MAJOR: major = "18" } = process.env;

type Given = Readonly<{
  /** The context that owns the database, or null for one whose commits are not announced. */
  wakes: string | null;
  trace?: Readonly<{ traceId: string; spanId?: string; parentSpanId?: string; traceState?: string }>;
  /** How a transaction of the caller's ends. Without one, each append is its own. */
  transaction?: "commit" | "rollback";
  /** Whether the appends are a single one, to several streams. */
  together?: true;
  /** Whether every event has its id already. */
  identified?: true;
  /** For how many milliseconds a statement of the transaction waits for a lock. */
  patience?: number;
  /** What the database holds before. */
  seed?: string;
  /** A stream to read in a transaction of its own, instead of the appends. */
  read?: Readonly<{ stream: string; most: number }>;
  appends: readonly Readonly<{
    stream: string;
    expected: number | "any";
    /** When its events happened, where that is not when they are stored. */
    occurred?: string;
    events: readonly Readonly<{ id?: string; kind: string; payload: JsonObject; metadata?: JsonObject }>[];
  }>[];
}>;

type Outcome = Readonly<{
  answers: readonly (
    | Readonly<{ stored: readonly unknown[] }>
    | Readonly<{ history: readonly unknown[] }>
    | Readonly<{ error: string }>
  )[];
  ended: "committed" | "rolled back" | null;
  logs: readonly Readonly<Record<string, unknown>>[];
}>;

/**
 * What another transaction does before it commits: its first statement before the appends begin, and
 * the others once they wait for it.
 */
type Beside = readonly [first: string, ...others: string[]];

type Left = Outcome &
  Readonly<{
    notices: readonly string[];
    events: readonly Readonly<Record<string, unknown>>[];
    streams: readonly Readonly<Record<string, unknown>>[];
  }>;

/**
 * Makes the same appends with `event-store.ts` and with the native event store, on two copies of an
 * empty database, and compares the answers, what is stored, what is announced and what is logged.
 * The native crate's README says how to run it.
 */
describe.skipIf([clusterUrl, marker, binary].every((value) => value === undefined))(
  "the native event store appends as event-store.ts does",
  () => {
    let sides: Awaited<ReturnType<typeof openSides>>;
    beforeAll(async () => {
      sides = await openSides();
    }, 60_000);
    afterAll(() => sides?.close());

    const both = async (given: Given, beside?: Beside) => {
      const typescript = await sides.typescript(given, beside);
      const native = await sides.native(given, beside);
      expect(native).toEqual(typescript);
      return native;
    };

    it("one event", async () => {
      const left = await both({ wakes: "catalog", appends: [category("cat_1", 0, ["created"])] });
      expect(left).toMatchObject({ answers: [{ stored: [{ id: "<event 1>", version: 1, position: "1" }] }], logs: [] });
      expect(left.events).toHaveLength(1);
      expect(left.streams).toEqual([{ stream_id: "catalog.category-cat_1", current_version: "1", moved: true }]);
      expect(left.notices).toEqual([
        '{"schemaVersion":1,"payloadVersion":1,"kind":"event-store.commit","source":"event-core-postgres",' +
          '"emittedAt":"<time>","correlationId":"<event 1>","payload":{"sourceContextName":"catalog",' +
          '"streamCategory":"catalog.category","firstGlobalPosition":"1","lastGlobalPosition":"1","eventCount":1,' +
          '"eventTypes":["catalog.category.created"]}}',
      ]);
    });

    it("several events of a traced request", async () => {
      const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
      const left = await both({
        wakes: "catalog",
        trace: { traceId, spanId: "00f067aa0ba902b7", parentSpanId: "b9c7c989f97918e1", traceState: "a=1" },
        appends: [
          category("cat_1", 0, ["created", "renamed", "created"]),
          category("cat_1", 3, ["renamed"]),
          category("cat_1", "any", ["renamed"]),
        ],
      });
      expect(left.events).toHaveLength(5);
      expect(left.notices.map(payloadOf)).toMatchObject([
        {
          correlationId: traceId,
          firstGlobalPosition: "1",
          lastGlobalPosition: "3",
          eventCount: 3,
          eventTypes: ["catalog.category.created", "catalog.category.renamed"],
        },
        { correlationId: traceId, firstGlobalPosition: "4", lastGlobalPosition: "4" },
        { correlationId: traceId, firstGlobalPosition: "5", lastGlobalPosition: "5" },
      ]);
    });

    it("events that happened before they are stored", async () => {
      const occurred = "2026-02-28T23:59:59.987Z";
      const one = { ...category("cat_1", 0, ["created", "renamed"]), occurred };
      const appends = [one, category("cat_1", 2, ["renamed"]), { ...category("cat_1", 1, ["renamed"]), occurred }];
      const left = await both({ wakes: "catalog", appends });
      const before = Date.parse(occurred) / 1_000;
      expect(left.events).toMatchObject([{ before }, { before }, { before: null }]);
      expect(left.streams).toMatchObject([{ current_version: "3", moved: true }]);
      expect(left.answers[2]).toEqual({ error: "concurrency_conflict" });
      const inside = await both({ wakes: "catalog", transaction: "commit", appends: [one, { ...one, events: [] }] });
      expect(inside.events).toEqual(left.events.slice(0, 2));
      expect(inside.notices).toHaveLength(1);
    });

    it("a stream whose name starts with something other than its owner", async () => {
      const left = await both({
        wakes: "platform-operations",
        appends: [{ stream: "support.request-sup_1", expected: 0, events: [{ kind: "support.opened", payload: {} }] }],
      });
      expect(left.notices.map(payloadOf)).toMatchObject([
        { sourceContextName: "platform-operations", streamCategory: "support.request" },
      ]);
    });

    it("an append without events", async () => {
      const left = await both({ wakes: "catalog", appends: [category("cat_1", 4, [])] });
      expect(left).toEqual({ answers: [{ stored: [] }], ended: null, logs: [], notices: [], events: [], streams: [] });
    });

    it("a context whose commits are not announced", async () => {
      const left = await both({ wakes: null, appends: [category("cat_1", 0, ["created"])] });
      expect(left).toMatchObject({ logs: [], notices: [] });
      expect(left.events).toHaveLength(1);
    });

    it("an append that is refused", async () => {
      const payload = { text: "x".repeat(EVENT_STORE_MAX_PAYLOAD_BYTES) };
      const left = await both({
        wakes: "catalog",
        appends: [
          category("cat_1", 1, ["created"]),
          { stream: "catalog.category-cat_1", expected: 0, events: [{ kind: "catalog.category.created", payload }] },
        ],
      });
      expect(left).toEqual({
        answers: [{ error: "concurrency_conflict" }, { error: "payload_too_large" }],
        ended: null,
        logs: [],
        notices: [],
        events: [],
        streams: [],
      });
    });

    it("an event that may be large, up to its own limit, and one that may not", async () => {
      const large = (kind: string, bytes: number) => ({
        stream: `ordering.order-${bytes}`,
        expected: 0,
        events: [{ kind, payload: { text: "x".repeat(bytes - 11) } }],
      });
      const left = await both({
        wakes: null,
        appends: [
          large("ordering.order.created", EVENT_STORE_LARGE_EVENT_MAX_PAYLOAD_BYTES),
          large("ordering.order.created", EVENT_STORE_LARGE_EVENT_MAX_PAYLOAD_BYTES + 1),
          large("ordering.order.reservation-confirmed", EVENT_STORE_MAX_PAYLOAD_BYTES + 1),
        ],
      });
      expect(left.answers).toEqual([
        { stored: [expect.anything()] },
        { error: "payload_too_large" },
        { error: "payload_too_large" },
      ]);
      expect(left.events).toHaveLength(1);
    });

    it("a notice of the most bytes there may be, and of one more", async () => {
      const appends = [category("cat_1", 0, ["created"])];
      const [least] = (await both({ wakes: "catalog", trace: { traceId: "t" }, appends })).notices;
      const bytes = least!.replace("<time>", new Date().toISOString()).length;
      const room = 1 + EVENT_STORE_WAKE_NOTIFICATION_MAX_PAYLOAD_BYTES - bytes;
      const most = await both({ wakes: "catalog", trace: { traceId: "t".repeat(room) }, appends });
      expect(most).toMatchObject({ logs: [] });
      expect(most.notices).toHaveLength(1);
      const over = await both({ wakes: "catalog", trace: { traceId: "t".repeat(room + 1) }, appends });
      expect(over).toMatchObject({ logs: [{ type: "event_store_wake.payload_rejected" }], notices: [] });
      expect(over.events).toHaveLength(1);
    });

    it("a notice the server refuses after the commit", async () => {
      const left = await both({
        wakes: "catalog",
        appends: [unannounced(["created"]), category("cat_1", 0, ["created"])],
      });
      expect(left).toMatchObject({ logs: [{ type: "event_store_wake.notification_failed" }] });
      expect(left.events).toHaveLength(2);
      expect(left.notices.map(payloadOf)).toMatchObject([{ streamCategory: "catalog.category" }]);
    });

    it("a transaction of the caller's", async () => {
      const appends = [category("cat_1", 0, ["created", "renamed"]), category("cat_2", 0, ["created"])];
      const kept = await both({ wakes: "catalog", transaction: "commit", appends });
      expect(kept).toMatchObject({ ended: "committed" });
      expect(kept.events).toHaveLength(3);
      expect(kept.notices).toHaveLength(2);
      const undone = await both({ wakes: "catalog", transaction: "rollback", appends });
      expect(undone.answers).toEqual(kept.answers);
      expect(undone).toMatchObject({ ended: "rolled back", notices: [], events: [], streams: [] });
      const refused = await both({
        wakes: "catalog",
        transaction: "commit",
        appends: [...appends, category("cat_1", 1, ["renamed"])],
      });
      expect(refused.answers).toEqual([...kept.answers, { error: "concurrency_conflict" }]);
      expect(refused).toMatchObject({ ended: "rolled back", notices: [], events: [], streams: [] });
    });

    it("a notice refused in a transaction of the caller's", async () => {
      const left = await both({
        wakes: "catalog",
        transaction: "commit",
        appends: [category("cat_1", 0, ["created"]), unannounced(["created"])],
      });
      expect(left).toMatchObject({
        answers: [{ stored: [{ version: 1 }] }, { error: "infrastructure_failure" }],
        ended: "rolled back",
        logs: [{ type: "event_store_wake.notification_failed", streamCategory: "catalog.unannounced" }],
        notices: [],
        events: [],
        streams: [],
      });
    });

    it("several streams together", async () => {
      const appends = [
        category("cat_2", 0, ["created", "renamed"]),
        category("cat_3", 0, []),
        category("cat_1", 0, ["created"]),
      ];
      const left = await both({ wakes: "catalog", together: true, appends });
      expect(left.answers).toMatchObject([
        { stored: [{ position: "1" }, { position: "2" }] },
        { stored: [] },
        { stored: [{ position: "3" }] },
      ]);
      expect(left.streams).toEqual([
        { stream_id: "catalog.category-cat_1", current_version: "1", moved: true },
        { stream_id: "catalog.category-cat_2", current_version: "2", moved: true },
        { stream_id: "catalog.category-cat_3", current_version: "0", moved: null },
      ]);
      expect(left.notices.map(payloadOf)).toMatchObject([
        { firstGlobalPosition: "1", lastGlobalPosition: "2" },
        { firstGlobalPosition: "3", lastGlobalPosition: "3" },
      ]);
      const kept = await both({ wakes: "catalog", together: true, transaction: "commit", appends });
      expect(kept).toEqual({ ...left, ended: "committed" });
      const undone = await both({ wakes: "catalog", together: true, transaction: "rollback", appends });
      expect(undone).toEqual({ ...left, ended: "rolled back", notices: [], events: [], streams: [] });
    });

    it("no streams, and only versions", async () => {
      const none = await both({ wakes: "catalog", together: true, appends: [] });
      expect(none).toEqual({ answers: [], ended: null, logs: [], notices: [], events: [], streams: [] });
      const appends = [category("cat_1", 0, []), category("cat_2", "any", [])];
      const held = await both({ wakes: "catalog", together: true, appends });
      expect(held).toMatchObject({ answers: [{ stored: [] }, { stored: [] }], notices: [], events: [] });
      expect(held.streams).toMatchObject([{ current_version: "0" }, { current_version: "0" }]);
    });

    it("several streams of which one is refused", async () => {
      const payload = { text: "x".repeat(EVENT_STORE_MAX_PAYLOAD_BYTES) };
      const large = { ...category("cat_2", 0, []), events: [{ kind: "catalog.category.created", payload }] };
      for (const [refused, error] of [
        [category("cat_2", 1, ["created"]), "concurrency_conflict"],
        [category("cat_2", 1, []), "concurrency_conflict"],
        [large, "payload_too_large"],
      ] as const) {
        const appends = [category("cat_1", 0, ["created"]), refused];
        const left = await both({ wakes: "catalog", together: true, appends });
        expect(left).toEqual({ answers: [{ error }], ended: null, logs: [], notices: [], events: [], streams: [] });
        const inside = await both({ wakes: "catalog", together: true, transaction: "commit", appends });
        expect(inside).toEqual({ ...left, ended: "rolled back" });
      }
    });

    it("several streams of which one cannot be announced", async () => {
      const appends = [category("cat_1", 0, ["created"]), unannounced(["created"]), category("cat_2", 0, ["created"])];
      const left = await both({ wakes: "catalog", together: true, appends });
      expect(left).toMatchObject({
        logs: [{ type: "event_store_wake.notification_failed", firstGlobalPosition: "2" }],
      });
      expect(left.events).toHaveLength(3);
      expect(left.notices.map(payloadOf)).toMatchObject([{ firstGlobalPosition: "1" }, { firstGlobalPosition: "3" }]);
    });

    it("a version that another writer moves first", async () => {
      const appends = [category("cat_2", 0, ["created"]), category("cat_1", 0, [])];
      const left = await both({ wakes: "catalog", together: true, appends }, [writes("catalog.category-cat_1", 1)]);
      expect(left).toMatchObject({ answers: [{ error: "concurrency_conflict" }], notices: [], events: [] });
      expect(left.streams).toEqual([{ stream_id: "catalog.category-cat_1", current_version: "1", moved: null }]);
    });

    it("streams that another writer takes in the order of their names", async () => {
      const appends = [category("cat_2", "any", ["created"]), category("cat_1", "any", ["created"])];
      const left = await sides.native({ wakes: "catalog", together: true, appends }, [
        writes("catalog.category-cat_1", 0),
        writes("catalog.category-cat_2", 0),
      ]);
      expect(left.answers).toMatchObject([{ stored: [{ position: "1" }] }, { stored: [{ position: "2" }] }]);
    });

    it("events whose ids are given", async () => {
      const appends = [category("cat_1", 0, ["created", "renamed"]), category("cat_2", 0, ["created"])];
      const left = await both({ wakes: "catalog", identified: true, appends: appends.map(named) });
      expect(left.events).toMatchObject([
        { event_id: "evt_cat_1-0" },
        { event_id: "evt_cat_1-1" },
        { event_id: "evt_cat_2-0" },
      ]);
      expect(left.answers).toMatchObject([
        { stored: [{ id: "evt_cat_1-0" }, { id: "evt_cat_1-1" }] },
        { stored: [{ id: "evt_cat_2-0" }] },
      ]);
      expect(left.notices.map(payloadOf)).toMatchObject([
        { correlationId: "evt_cat_1-0", eventCount: 2 },
        { correlationId: "evt_cat_2-0" },
      ]);
    });

    it("a receipt, what it names and a version it holds, in the caller's transaction", async () => {
      const payload = { events: ["evt_cat_1-0", "evt_cat_1-1"] };
      const receipt = { stream: "catalog.attempt-1", expected: 0, events: [{ kind: "catalog.attempt.kept", payload }] };
      const owner = category("cat_1", 0, ["created", "renamed"]);
      const appends = [named(receipt), named(owner), category("cat_2", 0, [])];
      const given = { wakes: "catalog", identified: true, together: true, transaction: "commit" } as const;
      const kept = await both({ ...given, appends });
      expect(kept).toMatchObject({
        answers: [{ stored: [{}] }, { stored: [{}, {}] }, { stored: [] }],
        ended: "committed",
      });
      expect(kept.events.map((event) => event.event_id)).toEqual(["evt_1-0", ...payload.events]);
      expect(kept.notices).toHaveLength(2);
      // None of it when the version it holds is another.
      const moved = await both({ ...given, appends: [...appends.slice(0, 2), category("cat_2", 1, [])] });
      expect(moved).toMatchObject({ answers: [{ error: "concurrency_conflict" }], events: [], streams: [] });
    });

    it("an id another event has", async () => {
      const [first, second] = [named(category("cat_1", 0, ["created"])), category("cat_2", 0, ["created"])];
      const taken = { ...second, events: second.events.map((event) => ({ ...event, id: "evt_cat_1-0" })) };
      const left = await both({ wakes: "catalog", identified: true, appends: [first, taken] });
      expect(left.answers).toMatchObject([{ stored: [{ version: 1 }] }, { error: "concurrency_conflict" }]);
      expect(left.events).toHaveLength(1);
      // The one difference: event-store.ts answers an event that is stored already as if it had stored it.
      const any = { ...first, expected: "any" } as const;
      const again = { wakes: "catalog", identified: true, appends: [any, any] } as const;
      const [typescript, native] = [await sides.typescript(again), await sides.native(again)];
      expect(typescript.answers).toEqual([left.answers[0], left.answers[0]]);
      expect(native.answers).toEqual(left.answers);
      expect(native.events).toEqual(typescript.events);
      expect(native.events).toHaveLength(1);
      // With the version it had before, neither does.
      const repeated = await both({ wakes: "catalog", identified: true, appends: [first, first] });
      expect(repeated.answers).toEqual(left.answers);
      // Given twice in one append it is refused before anything is sent.
      const twice = { ...first, events: [...first.events, ...first.events] };
      const refused = await sides.native({ wakes: "catalog", identified: true, appends: [twice] });
      expect(refused).toMatchObject({ answers: [{ error: "infrastructure_failure" }], events: [], streams: [] });
    });

    it("a stream locked for longer than the transaction waits", async () => {
      const appends = [category("cat_1", 0, ["created"])];
      const left = await both({ wakes: "catalog", transaction: "commit", patience: 500, appends }, [
        writes("catalog.category-cat_1", 0),
        "SELECT pg_sleep(1.5)",
      ]);
      expect(left).toMatchObject({ answers: [{ error: "concurrency_conflict" }], ended: "rolled back", events: [] });
    });

    const stream = "catalog.category-cat_1";
    /** A read of a stream, with these events in the database and this version as its head. */
    const stored = (versions: string, head: number | null, most = 600): Given => {
      const seed = `${head === null ? "" : `${writes(stream, head)};`}
        INSERT INTO event_store_events (event_id, stream_id, stream_version, tenant_id, stream_context_name,
          stream_category, event_type, payload, metadata, occurred_at, recorded_at, performed_by_user_id, for_account_id)
        SELECT 'evt_old-' || n, '${stream}', n, 'tnt_' || n, 'catalog', 'catalog.category', 'catalog.category.renamed',
          jsonb_build_object('at', n), '{"b": 1, "a": 2}', '2026-03-01T01:02:03.456789Z'::timestamptz + n * interval '1 day',
          '1999-12-31T23:59:59.9999+05:30', 'usr_old', 'acc_old'
        FROM (${versions}) AS old (n) ORDER BY n`;
      return { wakes: "catalog", patience: 500, seed, read: { stream, most }, appends: [] };
    };
    const readOf = async (versions: string, head: number | null, { most, beside }: ReadAs = {}) => {
      const { answers, notices } = await both(stored(versions, head, most), beside);
      expect(notices).toEqual([]);
      return answers[0];
    };
    const upTo = (last: number) => `SELECT generate_series(1, ${last})`;

    it("a history read with its tenant and times", async () => {
      expect(await readOf(upTo(2), 2)).toEqual({
        history: [1, 2].map((at) => ({
          id: `evt_old-${at}`,
          version: at,
          position: String(at),
          kind: "catalog.category.renamed",
          payload: { at },
          metadata: { a: 2, b: 1 },
          performedByUserId: "usr_old",
          forAccountId: "acc_old",
          tenantId: `tnt_${at}`,
          occurredAt: `2026-03-0${at + 1} 01:02:03.456Z`,
          recordedAt: "1999-12-31 18:29:59.999Z",
        })),
      });
      expect(await readOf(upTo(501), 501)).toMatchObject({ history: { length: 501, 500: { version: 501 } } });
      expect(await readOf(upTo(501), 501, { most: 501 })).toMatchObject({ history: { length: 501 } });
      expect(await readOf(upTo(0), 0)).toEqual({ history: [] });
      expect(await readOf(upTo(0), null)).toEqual({ history: [] });
    });

    it("a history that is too long, has a gap or is not as long as its head says", async () => {
      expect(await readOf(upTo(501), 501, { most: 500 })).toEqual({ error: "too_long" });
      for (const [versions, head] of [
        ["VALUES (1), (3)", 3],
        ["VALUES (2)", 2],
        [upTo(2), 3],
        [upTo(2), 1],
        [upTo(0), 1],
      ] as const)
        expect(await readOf(versions, head), `${versions}, ${head}`).toEqual({ error: "invalid_history" });
    });

    it("a history another writer adds to before its head is read", async () => {
      const beside: Beside = [
        "LOCK TABLE event_store_streams",
        `INSERT INTO event_store_events (event_id, stream_id, stream_version, tenant_id, stream_context_name,
            stream_category, event_type, payload, metadata, occurred_at, recorded_at, performed_by_user_id, for_account_id)
          SELECT 'evt_new', stream_id, 3, tenant_id, stream_context_name, stream_category, event_type, payload, metadata,
            occurred_at, recorded_at, performed_by_user_id, for_account_id
          FROM event_store_events WHERE stream_version = 2`,
        "UPDATE event_store_streams SET current_version = 3",
      ];
      const given = stored(upTo(2), 2);
      const [typescript, native] = [await sides.typescript(given, beside), await sides.native(given, beside)];
      expect(typescript.answers).toEqual([{ error: "invalid_history" }]);
      expect(native.answers).toMatchObject([{ history: [{ version: 1 }, { version: 2 }, { version: 3 }] }]);
    });

    it("a read that is cut off", async () => {
      const locked = (table: string): Beside => [`LOCK TABLE ${table}`, "SELECT pg_sleep(1.5)"];
      expect(await readOf(upTo(2), 2, { beside: locked("event_store_events") })).toEqual({
        error: "concurrency_conflict",
      });
      // The head is no read of the event store's, so what refuses it keeps its name.
      expect(await readOf(upTo(2), 2, { beside: locked("event_store_streams") })).toEqual({
        error: "infrastructure_failure",
      });
    });

    it("an append that waits for a reader to settle the last position", async () => {
      const reads = `SELECT pg_advisory_xact_lock(${EVENT_STORE_GLOBAL_APPEND_ADVISORY_LOCK_KEY}::bigint)`;
      const left = await both({ wakes: "catalog", appends: [category("cat_1", 0, ["created"])] }, [reads]);
      expect(left.answers).toMatchObject([{ stored: [{ position: "1" }] }]);
    });
  },
);

const category = (id: string, expected: number | "any", events: readonly string[]) => ({
  stream: `catalog.category-${id}`,
  expected,
  events: events.map((name, at) => ({
    kind: `catalog.category.${name}`,
    payload: { categoryId: id, name: `${name} "é" \u2028`, order: at + 0.1, tags: [null, true, -0, 1e21] },
    ...(at % 2 ? { metadata: { source: { at } } } : {}),
  })),
});

/** The same append with an id for each event, which tells nothing of when it was made. */
const named = (append: Given["appends"][number]) => ({
  ...append,
  events: append.events.map((event, at) => ({ ...event, id: `evt_${append.stream.split("-")[1]}-${at}` })),
});

type ReadAs = Readonly<{ most?: number; beside?: Beside }>;

/** Another writer's first append to a stream, up to its commit. */
const writes = (stream: string, version: number) =>
  `INSERT INTO event_store_streams (stream_id, current_version, updated_at) VALUES ('${stream}', ${version}, now())`;

/** A stream the database refuses a notice of. */
const unannounced = (events: readonly string[]) => ({
  ...category("cat_0", 0, events),
  stream: "catalog.unannounced-1",
});

const openPool = (url: string) =>
  createPgPool(url, { max: 1 }) as PgTransactionalPool & Readonly<{ end: () => Promise<void> }>;

const payloadOf = (notice: string) => {
  const { correlationId, payload } = JSON.parse(notice) as { correlationId: string; payload: JsonObject };
  return { correlationId, ...payload };
};

async function openSides() {
  const url = new RegExp(
    `^postgresql://${clusterName}:[0-9a-f]{64}@127\\.0\\.0\\.1:[1-9]\\d{0,4}/${clusterName}$`,
    "u",
  ).test(clusterUrl ?? "")
    ? new URL(clusterUrl!)
    : null;
  const isAllowed = /^[0-9a-f]{64}$/u.test(marker ?? "") && isAbsolute(binary ?? "") && ["16", "18"].includes(major);
  if (!url || url.port === "5432" || !isAllowed) throw new Error("invalid native event store parity configuration");

  const closing: (() => Promise<unknown>)[] = [];
  const close = async () => {
    for (const end of closing.splice(0).reverse()) await end();
  };
  try {
    const admin = openPool(url.href);
    closing.push(() => admin.end());
    const { rows } = await admin.query<{ fresh: boolean }>(
      `SELECT current_database() = $1 AND current_user = $1 AND r.rolsuper AND d.datdba = r.oid
          AND shobj_description(d.oid, 'pg_database') = $2
          AND current_setting('server_version_num')::int / 10000 = $3
          AND NOT EXISTS (SELECT FROM pg_database WHERE datname NOT IN ($1, 'postgres', 'template0', 'template1'))
          AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname = $4) AS fresh
        FROM pg_database d JOIN pg_roles r ON r.rolname = current_user WHERE d.datname = current_database()`,
      [clusterName, `event-store-native-parity:${marker}`, Number(major), role],
    );
    if (rows[0]?.fresh !== true) throw new Error("the parity cluster is not the fresh, marked one it must be");

    const password = randomBytes(32).toString("hex");
    await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
    const typescript = await openDatabase("typescript");
    const native = await openDatabase("native");
    await native.pool.query(`
      GRANT SELECT, INSERT, UPDATE ON event_store_streams TO ${role};
      GRANT SELECT, INSERT ON event_store_events TO ${role};
      GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO ${role};`);

    const dir = await mkdtemp(join(tmpdir(), "event-store-native-parity-"));
    closing.push(() => rm(dir, { recursive: true, force: true }));
    const certificates = await createCertificates(dir);
    const proxy = await startTlsProxy(certificates.serverA, { host: "127.0.0.1", port: Number(url.port) });
    closing.push(proxy.close);
    const nativeUrl = new URL(native.url);
    nativeUrl.username = role;
    nativeUrl.password = password;
    nativeUrl.hostname = "localhost";
    nativeUrl.port = String(proxy.port);
    nativeUrl.search = String(
      new URLSearchParams({ sslmode: "verify-full", uselibpqcompat: "true", sslrootcert: certificates.caA }),
    );
    return {
      typescript: (given: Given, beside?: Beside) =>
        typescript.leftBy(given, () => inTypeScript(typescript.url, given), beside),
      native: (given: Given, beside?: Beside) =>
        native.leftBy(given, () => natively({ ...given, url: nativeUrl.href }, certificates.caA), beside),
      close,
    };

    async function openDatabase(side: string) {
      const name = `event_store_${side}`;
      await admin.query(`CREATE DATABASE ${name}`);
      const own = new URL(url!);
      own.pathname = `/${name}`;
      const setup = openPool(own.href);
      await setup.query(eventCorePostgresSchemaSql);
      // An unqualified pg_notify is this one, which refuses to announce one category of streams.
      await setup.query(`
        CREATE FUNCTION public.pg_notify(channel text, notice text) RETURNS void LANGUAGE plpgsql AS $$
        BEGIN
          IF notice::jsonb #>> '{payload,streamCategory}' = 'catalog.unannounced' THEN
            RAISE EXCEPTION 'this category is not announced';
          END IF;
          PERFORM pg_catalog.pg_notify(channel, notice);
        END $$;
        ALTER DATABASE ${name} SET search_path = public, pg_catalog;`);
      await setup.end();

      const pool = openPool(own.href);
      closing.push(() => pool.end());
      const listener = createPgClient(own.href);
      const heard: string[] = [];
      listener.on("notification", ({ payload }) => heard.push(payload ?? ""));
      await listener.connect();
      closing.push(() => listener.end());
      await listener.query(`LISTEN ${channel}`);
      const appendBeside = async ([first, ...others]: Beside, append: () => Promise<Outcome>) => {
        const other = createPgClient(own.href);
        await other.connect();
        const goOn = async () => {
          await vi.waitFor(async () => {
            const waiting = await pool.query(
              "SELECT FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
            );
            expect(waiting.rows).toHaveLength(1);
          }, 10_000);
          for (const statement of [...others, "COMMIT"]) await other.query(statement);
        };
        try {
          await other.query("BEGIN");
          await other.query(first);
          const [outcome] = await Promise.all([append(), goOn()]);
          return outcome;
        } finally {
          await other.end();
        }
      };
      const leftBy = async ({ seed }: Given, append: () => Promise<Outcome>, beside?: Beside): Promise<Left> => {
        await pool.query("TRUNCATE event_store_events, event_store_streams RESTART IDENTITY CASCADE");
        if (seed) await pool.query(seed);
        heard.length = 0;
        const outcome = await (beside ? appendBeside(beside, append) : append());
        // Notices arrive in the order of their commits, so none is missing once this one is here.
        const end = randomBytes(8).toString("hex");
        await pool.query("SELECT pg_catalog.pg_notify($1, $2)", [channel, end]);
        await vi.waitFor(() => expect(heard.at(-1)).toBe(end), 5_000);
        const events = await pool.query<{ row: Record<string, unknown> }>(
          `SELECT to_jsonb(e) - 'occurred_at' - 'recorded_at'
              || jsonb_build_object('before', extract(epoch FROM NULLIF(occurred_at, recorded_at))) AS row
            FROM event_store_events e ORDER BY global_position`,
        );
        const streams = await pool.query<Record<string, unknown>>(
          `SELECT stream_id, current_version, updated_at = (SELECT recorded_at FROM event_store_events e
              WHERE e.stream_id = s.stream_id AND stream_version = current_version) AS moved
            FROM event_store_streams s ORDER BY stream_id COLLATE "C"`,
        );
        return neutral({
          ...outcome,
          notices: heard.slice(0, -1),
          events: events.rows.map(({ row }) => row),
          streams: streams.rows,
        });
      };
      return { url: own.href, pool, leftBy };
    }
  } catch (error) {
    await close();
    throw error;
  }
}

/** Gives every event id its number and every time the same text. A notice stays the text that was sent. */
function neutral(left: Left): Left {
  const ids = new Map<string, string>();
  const text = JSON.stringify(left)
    .replace(/evt_[0-9A-HJKMNP-TV-Z]{26}/gu, (id) => {
      ids.set(id, ids.get(id) ?? `<event ${ids.size + 1}>`);
      return ids.get(id)!;
    })
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/gu, "<time>");
  return JSON.parse(text) as Left;
}

async function inTypeScript(url: string, given: Given): Promise<Outcome> {
  const logs: Outcome["logs"][number][] = [];
  const log = (
    type: string,
    event: EventStoreWakeNotificationFailedEvent | EventStoreWakeNotificationPayloadRejectedEvent,
  ) => logs.push(logged({ ...event, type }));
  const pool = openPool(url);
  try {
    const store = createPostgresEventStore({
      pool,
      wakeNotifications: {
        enabled: given.wakes !== null,
        observer: {
          notificationFailed: (event) => log("event_store_wake.notification_failed", event),
          payloadRejected: (event) => log("event_store_wake.payload_rejected", event),
        },
      },
    });
    const undone = new Error("the caller rolls back");
    const inTransaction = async <T>(work: (client: PgQueryable) => Promise<T>) =>
      withPgTransaction(pool, async (client) => {
        if (given.patience) await client.query(`SET LOCAL lock_timeout = ${given.patience}`);
        return work(client);
      });
    if (given.read) {
      const { stream, most } = given.read;
      const answer = await inTransaction((client) => readToHead(store, client, stream, most)).then(
        (history) => ({ history: history.map(recorded) }),
        (error: unknown) => ({ error: refusalOf(error) }),
      );
      return { answers: [answer], ended: null, logs };
    }
    const context = {
      tenantId: "tnt_parity",
      audit: { performedByUserId: "usr_parity", forAccountId: "acc_parity" },
      ...(given.trace ? { trace: given.trace } : {}),
    } as AppendToStreamInput["context"];
    const answers: Outcome["answers"][number][] = [];
    const inputs = given.appends.map(
      ({ stream, expected, occurred, events }): AppendToStreamInput => ({
        streamId: stream,
        ...(given.wakes && !stream.startsWith(`${given.wakes}.`) ? { wakeSourceContextName: given.wakes } : {}),
        expectedVersion: expected,
        events: events.map(({ id, kind, ...event }) => ({
          ...(id ? { eventId: id as StoredEvent["eventId"] } : {}),
          eventType: kind,
          ...(occurred ? { occurredAt: occurred as StoredEvent["occurredAt"] } : {}),
          ...event,
        })),
        context,
      }),
    );
    /** Whether every append was made. In a transaction the first refusal is the last append. */
    const appendAll = async (
      one: (input: AppendToStreamInput) => Promise<readonly StoredEvent[]>,
      several: (inputs: readonly AppendToStreamInput[]) => Promise<readonly AppendToStreamsResult[]>,
    ) => {
      const appends = given.together
        ? [async () => (await several(inputs)).map(({ storedEvents }) => storedEvents)]
        : inputs.map((input) => async () => [await one(input)]);
      for (const append of appends)
        try {
          answers.push(...(await append()).map((stored) => ({ stored: stored.map(answered) })));
        } catch (error) {
          answers.push({ error: (error as Readonly<{ code: string }>).code });
          if (given.transaction) return false;
        }
      return true;
    };
    if (!given.transaction) {
      await appendAll(store.appendToStream, store.appendToStreams!);
      return { answers, ended: null, logs };
    }
    const ended = await inTransaction(async (client) => {
      const isDone = await appendAll(
        (input) => store.appendToStreamInTransaction(client, input),
        (inputs) => store.appendToStreamsInTransaction(client, inputs),
      );
      if (!isDone || given.transaction === "rollback") throw undone;
      return "committed" as const;
    }).catch((error: unknown) => {
      if (error !== undone) throw error;
      return "rolled back" as const;
    });
    return { answers, ended, logs };
  } finally {
    await pool.end();
  }
}

async function natively(input: Given & Readonly<{ url: string }>, ca: string): Promise<Outcome> {
  const running = promisify(execFile)(binary!, [], {
    env: { PATH: process.env.PATH, DEPLOYMENT_ENVIRONMENT: "test", CHASE_SETS_DEV_POSTGRES_CA: ca },
    // An event that may be large is said back whole.
    maxBuffer: 8 * EVENT_STORE_LARGE_EVENT_MAX_PAYLOAD_BYTES,
    timeout: 30_000,
  });
  running.child.stdin?.end(JSON.stringify(input));
  const { logs, ...outcome } = JSON.parse((await running).stdout) as Outcome;
  for (const { type, error, reason } of logs) {
    const isRefused = type === "event_store_wake.notification_failed";
    expect([error, reason]).toEqual(
      isRefused ? ["refused by the database (P0001)", undefined] : [undefined, "the notice is over 4096 bytes"],
    );
  }
  return { ...outcome, logs: logs.map(logged) };
}

/** As `account-management/api/fences.ts` reads a history that a receipt is proved from. */
async function readToHead(store: PostgresEventStore, client: PgQueryable, stream: string, most: number) {
  const history = await readCompleteStream(
    { readStream: (input) => store.readStreamInTransaction(client, input) },
    { streamId: stream, maxEvents: most },
  );
  const head = await client.query<{ current_version: number }>(
    "SELECT current_version FROM event_store_streams WHERE stream_id = $1",
    [stream],
  );
  if (Number(head.rows[0]?.current_version ?? 0) !== history.length)
    throw new EventStreamInvalidHistoryError("The history is not as long as its head says.");
  return history;
}

function refusalOf(error: unknown) {
  if (error instanceof EventStreamTooLongError) return "too_long";
  if (error instanceof EventStreamInvalidHistoryError) return "invalid_history";
  const { code } = error as Readonly<{ code?: string }>;
  return code === "concurrency_conflict" ? code : "infrastructure_failure";
}

/** The times in a form that `neutral` leaves alone. */
const recorded = (event: StoredEvent) => ({
  ...answered(event),
  tenantId: event.tenantId,
  occurredAt: event.occurredAt.replace("T", " "),
  recordedAt: event.recordedAt.replace("T", " "),
});

const answered = (event: StoredEvent) => ({
  id: event.eventId,
  version: event.streamVersion,
  position: event.globalPosition,
  kind: event.eventType,
  payload: event.payload,
  metadata: event.metadata,
  performedByUserId: event.performedByUserId,
  forAccountId: event.forAccountId,
});

const logged = (event: Readonly<Record<string, unknown>>) => ({
  type: event.type,
  sourceContextName: event.sourceContextName,
  streamCategory: event.streamCategory,
  firstGlobalPosition: event.firstGlobalPosition,
  lastGlobalPosition: event.lastGlobalPosition,
  eventCount: event.eventCount,
  correlationId: event.correlationId,
});
