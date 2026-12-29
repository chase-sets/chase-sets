import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  ConfigurationEpochError,
  type ConfigurationClosureStatus,
  type ConfigurationConsumer,
} from "@chase-sets/event-core/configuration-epoch";
import { createEventStoreError } from "@chase-sets/event-core/event-store";
import type { RequestTerminal, ReserveOwnerStreamInput } from "@chase-sets/event-core/owner-stream-reservation";
import type { JsonObject } from "@chase-sets/primitives/json";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  boundStep,
  createPostgresConfigurationEpochStore,
  initializeConfigurationConsumer,
  withConfigurationEpochTransaction,
} from "./configuration-epoch";
import { createCertificates, startTlsProxy } from "./managed-postgres-tls.test-support";
import {
  enrollOwnerPredicateWriteInTransaction,
  ownerPredicateKey,
  reserveOwnerPredicateInTransaction,
  withOwnerPredicateWrite,
} from "./owner-predicate-enrollment";
import {
  applyOwnerStreamInvalidationInTransaction,
  beginOwnerStreamInvalidationInTransaction,
  createPostgresOwnerStreamReservationStore,
  lockOwnerStreamInvalidationsInTransaction,
  openRequestTerminalInTransaction,
  reserveOwnerStreamInTransaction,
} from "./owner-stream-reservation";
import { createPgPool } from "./pool";
import { eventCorePostgresSchemaSql } from "./schema";
import type { PgQueryable, PgTransactionalPool } from "./types";

/** The user and the database of the disposable cluster. */
const clusterName = "owner_writes_native_parity";
/** The native side's only login. It owns nothing. */
const role = "owner_writes_native";
const { OWNER_WRITES_NATIVE_PARITY_URL: clusterUrl, OWNER_WRITES_NATIVE_PARITY_MARKER: marker } = process.env;
const { OWNER_WRITES_NATIVE_PARITY_BINARY: binary, OWNER_WRITES_NATIVE_PARITY_PG_MAJOR: major = "18" } = process.env;

const connections = 4;
/** The database a key or a stock is in, two that decide on it, and one nobody can reach. */
type Place = "owner" | "first" | "second" | "nowhere";
type Runtime = "typescript" | "native";
type Source = Readonly<{
  incarnation: string;
  routes: readonly (ConfigurationConsumer & Readonly<{ url: Place }>)[];
  /** Whether its keys are created in the table of things, and not in their journals. */
  things?: true;
}>;
type Step =
  | Readonly<{
      do: "closures";
      parts: readonly Readonly<{ do: "lock" | "begin" | "install"; source: Source; key: string }>[];
      undo?: true;
    }>
  | Readonly<{ do: "drive"; source: Source; key: string }>
  | Readonly<{ do: "identify"; store: string }>
  | Readonly<{ do: "write" | "stock"; keys: readonly string[]; consumer?: Place; note: string; undo?: true }>
  | Readonly<{ do: "name"; kind: string; keys: readonly string[] }>
  | Readonly<{ do: "wait" }>;
type Pool = PgTransactionalPool & Readonly<{ end: () => Promise<void> }>;
type Rows = readonly Readonly<Record<string, unknown>>[];
type Left = Readonly<Record<Exclude<Place, "nowhere">, Readonly<Record<keyof typeof tables, Rows>>>>;
type Told = Readonly<{ answers: readonly unknown[]; left: Left }>;
type World = Readonly<{
  /** Has the runtime whose turn it is do a step. */
  does: (step: Step) => Promise<unknown>;
  pools: Readonly<Record<Place, Pool>>;
}>;

const first = { storeId: "first", incarnation: "one", url: "first" } as const;
const second = { storeId: "second", incarnation: "two", url: "second" } as const;
const both: Source = { incarnation: "src_1", routes: [first, second] };
const things: Source = { incarnation: "src_1", routes: [], things: true };
const timedOut = "Configuration epoch: participation query timed out; closure remains pending";
const pending = "Owner predicate write pending original terminal settlement.";

/** Everything a step may leave behind, but the times. */
const tables = {
  journals: "SELECT role, key, sequence::int, record::text, digest FROM event_configuration_guard_history",
  heads: "SELECT role, key, sequence::int, digest FROM event_configuration_journal_heads",
  identity: "SELECT store_id, incarnation FROM event_configuration_store_identity",
  invalidations: `SELECT owner_stream_id, generation::int, status, affected_reservation_ids AS reservations
    FROM event_owner_stream_invalidations`,
  reservations: `SELECT reservation_id, status, release_status, released_at IS NOT NULL AS released
    FROM event_owner_stream_reservations`,
  terminals: "SELECT request_id, status FROM event_request_terminals",
  notes: "SELECT note FROM notes",
} as const;

/**
 * Does the same steps in TypeScript, natively, and with the two taking turns, each time from the same
 * state, and compares the answers and what is stored. The native crate's README says how to run it.
 */
describe.skipIf([clusterUrl, marker, binary].every((value) => value === undefined))(
  "what a write owes to those who decided on what it changes",
  () => {
    let sides: Awaited<ReturnType<typeof openSides>>;
    beforeAll(async () => {
      sides = await openSides();
    }, 60_000);
    afterAll(() => sides?.close());

    const alike = async (scenario: (world: World) => Promise<unknown>): Promise<Told> => {
      const typescript = await sides.play(["typescript"], scenario);
      for (const turns of [["native"], ["typescript", "native"], ["native", "typescript"]] as const)
        expect(await sides.play(turns, scenario), turns.join(" then ")).toEqual(typescript);
      return typescript;
    };

    describe("a configuration", () => {
      it("is closed at every store before it changes", async () => {
        const { answers, left } = await alike(async (world) => {
          await created(world, both, "k", [first, second]);
          for (let epoch = 0; epoch < 2; epoch += 1) {
            await world.does(closures(["begin", both, "k"]));
            await world.does(closures(["begin", both, "k"]));
            await world.does({ do: "drive", source: both, key: "k" });
            await world.does({ do: "drive", source: both, key: "k" });
            await world.does(closures(["install", both, "k"]));
          }
        });
        const closure = { key: "k", epoch: 0, topologyRevision: 2, reason: null, permanent: false };
        const waiting = { ...closure, status: "PENDING", pendingConsumers: [named(first), named(second)] };
        expect(answers.slice(0, 5)).toEqual([
          [waiting],
          [waiting],
          { ...waiting, pendingConsumers: [] },
          { ...waiting, pendingConsumers: [] },
          [{ ...closure, epoch: 1, status: "OPEN", pendingConsumers: [] }],
        ]);
        expect(left.owner.journals).toHaveLength(11);
        expect(recordsOf(left.first)).toEqual(
          [0, 1].map((closedThroughEpoch) => ({
            kind: "CLOSED_THROUGH",
            guard: { sourceIncarnation: "src_1", keyCreationEpoch: 0, closedThroughEpoch, topologyRevision: 2 },
          })),
        );
      });

      it("may be older than its journal, and change together with another", async () => {
        const standing: Source = { ...both, incarnation: "src_2", things: true };
        const { answers, left } = await alike(async (world) => {
          await world.pools.owner.query("INSERT INTO things (key, epoch) VALUES ('policy', 0), ('standing', 7)");
          await register(world, standing, "standing", first);
          const change = (what: "begin" | "install", undo?: true) =>
            world.does({ ...closures([what, things, "policy"], [what, standing, "standing"]), undo });
          await change("begin", true);
          await change("begin");
          await change("install");
          await world.does({ do: "drive", source: standing, key: "standing" });
          await change("install", true);
          await change("install");
          await world.does(
            closures(["lock", things, "policy"], ["begin", things, "policy"], ["install", things, "policy"]),
          );
        });
        expect(answers).toMatchObject([
          { error: "undone" },
          [
            { epoch: 0, status: "PENDING", pendingConsumers: [] },
            { epoch: 7, status: "PENDING", pendingConsumers: [named(first)] },
          ],
          refused("installation requires every CLOSED-THROUGH receipt"),
          { epoch: 7, status: "PENDING", pendingConsumers: [] },
          { error: "undone" },
          [
            { epoch: 1, status: "OPEN" },
            { epoch: 8, status: "OPEN" },
          ],
          [
            { epoch: 1, status: "PENDING" },
            { epoch: 2, status: "OPEN" },
          ],
        ]);
        expect(recordsOf(left.owner).map(({ kind }) => kind)).toEqual([
          ...["CLOSING", "APPLIED", "CLOSING", "APPLIED"],
          ...["REGISTERED", "CLOSING", "RECEIPT", "APPLIED"],
        ]);
      });

      it("is not closed as asked", async () => {
        const { answers } = await alike(async (world) => {
          await created(world, both, "k", []);
          for (const [source, key] of [
            [both, "another"],
            [things, "another"],
            [both, ""],
            [both, "x".repeat(513)],
            [{ ...both, incarnation: "src_2" }, "k"],
            [{ ...both, incarnation: "" }, "k"],
            [{ ...both, routes: [first, { ...first, incarnation: "two" }] }, "k"],
          ] as const) {
            await world.does(closures(["begin", source, key]));
            await world.does({ do: "drive", source, key });
          }
          await world.does(closures(["install", both, "k"]));
          await world.does({ do: "drive", source: both, key: "k" });
        });
        const absent = refused("partial or absent source history");
        const name = refused("invalid key or incarnation");
        const old = refused("old source incarnation");
        const twice = refused("duplicate consumer routes");
        expect(answers).toEqual([
          ...[absent, absent, absent, absent, name, absent, name, absent, old, old, name, name, twice, twice],
          refused("installation requires every CLOSED-THROUGH receipt"),
          refused("not CLOSING"),
        ]);
      });

      it("waits for a store that cannot be asked", async () => {
        const { answers, left } = await alike(async (world) => {
          await created(world, both, "k", [first, second]);
          await world.does(closures(["begin", both, "k"]));
          for (const routes of [
            [first],
            [first],
            [first, { ...second, url: "nowhere" as const }],
            [first, { ...second, url: "first" as const }],
          ])
            await world.does({ do: "drive", source: { ...both, routes }, key: "k" });
          await world.does(closures(["begin", both, "k"]));
          await world.does({ do: "drive", source: both, key: "k" });
          await world.does(closures(["install", both, "k"]));
        });
        const blocked = { status: "BLOCKED", pendingConsumers: [named(second)] };
        const away = { ...blocked, reason: "Configuration epoch: unavailable store second", permanent: true };
        const old = "Configuration epoch: unknown or old consumer store incarnation";
        const noted = "consumer second closure unavailable";
        expect(answers).toMatchObject([
          [{ status: "PENDING" }],
          away,
          away,
          { ...blocked, reason: "the database", permanent: false },
          { ...blocked, reason: old, permanent: true },
          [{ ...blocked, reason: noted, permanent: false }],
          { status: "BLOCKED", pendingConsumers: [], reason: noted },
          [{ status: "OPEN", epoch: 1, reason: null }],
        ]);
        expect(recordsOf(left.owner).filter(({ kind }) => kind === "BLOCKED")).toHaveLength(1);
      }, 60_000);

      it("goes on after a receipt was lost", async () => {
        const { answers, left } = await alike(async (world) => {
          await created(world, both, "k", [first]);
          await world.does(closures(["begin", both, "k"]));
          await world.pools.owner.query("INSERT INTO refused (kind) VALUES ('RECEIPT')");
          await world.does({ do: "drive", source: both, key: "k" });
          await world.pools.owner.query("TRUNCATE refused");
          await world.does({ do: "drive", source: both, key: "k" });
        });
        expect(answers.slice(1)).toMatchObject([
          { status: "BLOCKED", reason: "the database", permanent: false, pendingConsumers: [named(first)] },
          { status: "BLOCKED", pendingConsumers: [] },
        ]);
        expect(left.first.journals).toHaveLength(1);
      });

      it("waits no more than 5 seconds for a lock or a connection", async () => {
        const { answers } = await alike(async (world) => {
          await created(world, both, "k", [first]);
          const held = (place: Place, step: Step) =>
            holding(world.pools[place], "configuration_epoch:k", () => world.does(step));
          await held("owner", closures(["begin", both, "k"]));
          await world.does(closures(["begin", both, "k"]));
          await held("first", { do: "drive", source: both, key: "k" });
          await world.does({ do: "drive", source: both, key: "k" });
          await world.does({ do: "wait" });
        });
        expect(answers).toMatchObject([
          { error: timedOut },
          [{ status: "PENDING" }],
          { status: "BLOCKED", reason: timedOut, permanent: false },
          { status: "BLOCKED", pendingConsumers: [] },
          refused("participation connection timed out; closure remains pending"),
        ]);
      }, 120_000);

      it("has a journal that is damaged", async () => {
        const history = "event_configuration_guard_history";
        const heads = "event_configuration_journal_heads";
        const { answers } = await alike(async (world) => {
          for (const damage of [
            `DELETE FROM ${heads}`,
            `DELETE FROM ${history}`,
            `DELETE FROM ${history} WHERE sequence = 1`,
            `UPDATE ${heads} SET sequence = 9`,
            `UPDATE ${history} SET sequence = 9 WHERE sequence = 2`,
            `UPDATE ${history} SET record = '"text"' WHERE sequence = 2`,
            `UPDATE ${history} SET record = 'null' WHERE sequence = 2`,
            `UPDATE ${history} SET digest = repeat('0', 64) WHERE sequence = 1`,
            `UPDATE ${history} SET record = '{"kind":"CREATED","sourceIncarnation":"src_2","keyCreationEpoch":0}'
              WHERE sequence = 1`,
            `UPDATE ${heads} SET digest = repeat('0', 64)`,
            // The same record written another way, which its digest is not made of.
            `UPDATE ${history} SET record = '{ "kind" : "CREATED", "sourceIncarnation": "\\u0073rc_1", "keyCreationEpoch": 0 }'
              WHERE sequence = 1`,
          ]) {
            await world.pools.owner.query(`TRUNCATE ${history}, ${heads}`);
            await created(world, both, "k", [first]);
            await world.pools.owner.query(damage);
            await world.does(closures(["begin", both, "k"]));
          }
        });
        const partial = refused("partial journal history");
        const sequence = refused("corrupt journal sequence");
        const record = refused("corrupt journal record");
        expect(answers.slice(0, 10)).toEqual([
          ...[partial, partial, partial, partial, sequence, sequence, sequence, record, record],
          refused("corrupt journal tail"),
        ]);
        expect(answers[10]).toMatchObject([{ status: "PENDING" }]);
      });

      it("has a journal that tells what cannot have been", async () => {
        const start = { kind: "CREATED", sourceIncarnation: "src_1", keyCreationEpoch: 0 };
        const at = { epoch: 0, topologyRevision: 0 };
        const guard = { sourceIncarnation: "src_1", keyCreationEpoch: 0, closedThroughEpoch: 0, topologyRevision: 0 };
        const consumer = named(first);
        const registered = { kind: "REGISTERED", consumer };
        const journals: readonly (readonly JsonObject[])[] = [
          [start, start],
          [start, { kind: "SEALED" }],
          [{ kind: "BLOCKED", reason: "x" }],
          [{ ...start, keyCreationEpoch: 2 ** 53 }],
          [{ ...start, sourceIncarnation: "" }],
          [start, registered, { kind: "REGISTERED", consumer: { ...consumer, incarnation: "x" } }],
          [start, { kind: "RETIRED", consumer }],
          [start, { kind: "RECEIPT", ...at, consumer }],
          [start, { kind: "CLOSING", ...at, epoch: 1 }],
          [start, { kind: "APPLIED", ...at }],
          [start, { kind: "CLOSED_THROUGH", guard }],
          // These two can have been. A member nobody knows is part of the digest.
          [{ ...start, note: { b: 1, a: [1.5, null] } }],
          [start, registered, { kind: "RETIRED", consumer }],
        ];
        const { answers } = await alike(async (world) => {
          for (const [number, records] of journals.entries()) {
            await writeJournal(world.pools.owner, "source", `k${number}`, records);
            await world.does(closures(["begin", both, `k${number}`]));
          }
        });
        for (const answer of answers.slice(0, 11))
          expect(answer).toEqual({ error: expect.stringMatching(/^Configuration epoch: /u) as string });
        expect(answers.slice(11)).toMatchObject([
          [{ status: "PENDING", topologyRevision: 0 }],
          [{ status: "PENDING", topologyRevision: 2, pendingConsumers: [] }],
        ]);
      });

      it("is decided on by a store that knows another history of it", async () => {
        const guard = { sourceIncarnation: "src_1", keyCreationEpoch: 0, closedThroughEpoch: 0, topologyRevision: 1 };
        const through = (changes: JsonObject) => ({ kind: "CLOSED_THROUGH", guard: { ...guard, ...changes } });
        const journals: readonly (readonly JsonObject[])[] = [
          [through({})],
          [through({ closedThroughEpoch: 1 })],
          [through({ topologyRevision: 0 })],
          [through({ sourceIncarnation: "src_0" })],
          [through({}), through({})],
          [{ kind: "BLOCKED", reason: "x" }],
        ];
        const { answers } = await alike(async (world) => {
          for (const [number, records] of journals.entries()) {
            const key = `k${number}`;
            await created(world, both, key, [first]);
            await writeJournal(world.pools.first, "consumer", key, records);
            await world.does(closures(["begin", both, key]));
            await world.does({ do: "drive", source: both, key });
          }
        });
        const driven = answers.filter((_, at) => at % 2 === 1);
        expect(driven[0]).toMatchObject({ status: "PENDING", pendingConsumers: [] });
        for (const answer of driven.slice(1)) expect(answer).toMatchObject({ status: "BLOCKED", permanent: true });
      });

      it("is closed by both runtimes at once", async () => {
        for (let round = 0; round < 10; round += 1) {
          const { left } = await sides.play(["typescript", "native"], async (world) => {
            await created(world, both, "k", [first, second]);
            await world.does(closures(["begin", both, "k"]));
            const drive = () => world.does({ do: "drive", source: both, key: "k" });
            for (const answer of await Promise.all([drive(), drive()]))
              expect(answer).toMatchObject({ status: "PENDING", pendingConsumers: [], permanent: false });
            await world.does(closures(["install", both, "k"]));
          });
          expect([left.owner, left.first, left.second].map(({ journals }) => journals.length)).toEqual([7, 1, 1]);
        }
      });
    });
    it("a store says who it is", async () => {
      const { answers, left } = await alike(async (world) => {
        await world.pools.owner.query("TRUNCATE event_configuration_store_identity");
        for (const store of ["owner", "owner", "another"]) await world.does({ do: "identify", store });
      });
      const identity = { storeId: "owner", incarnation: "<uuid 1>" };
      expect(answers).toEqual([identity, identity, refused("unknown or old consumer store incarnation")]);
      expect(left.owner.identity).toEqual([{ store_id: "owner", incarnation: "<uuid 1>" }]);
    });

    it("a predicate has a name", async () => {
      const { answers } = await alike(async (world) => {
        await world.does({ do: "name", kind: "repricing-stock", keys: ["acc_1", "inv_1"] });
        await world.does({ do: "name", kind: "k", keys: [] });
        await world.does({ do: "name", kind: "k", keys: ['a"b\\', "\u2028\u0001\u00e9\u{1f0a1}", "\u007f/"] });
      });
      expect(answers[0]).toBe('predicate:["repricing-stock","acc_1","inv_1"]');
    });

    describe("a write", () => {
      const key = ownerPredicateKey("policy", "acc_1");
      const other = ownerPredicateKey("policy", "acc_2");
      const write = (note: string, changes: Partial<Extract<Step, { note: string }>> = {}): Step => ({
        do: "write",
        keys: [key],
        consumer: "first",
        note,
        ...changes,
      });

      it("changes what nobody decided on", async () => {
        const { answers, left } = await alike(async (world) => {
          await world.does(write("one"));
          await world.does(write("two", { keys: [other, key, other] }));
          await world.does(write("three", { keys: [] }));
          await world.does(write("undone", { undo: true }));
        });
        expect(answers).toEqual([{ tries: 1 }, { tries: 1 }, { tries: 1 }, { error: "undone" }]);
        expect(left.owner).toMatchObject({
          notes: [{ note: "one" }, { note: "three" }, { note: "two" }],
          invalidations: [
            { owner_stream_id: key, generation: 2, status: "APPLIED" },
            { owner_stream_id: other, generation: 1, status: "APPLIED" },
          ],
        });
      });

      it("aborts the requests that decided on it, or takes what became of them", async () => {
        const { answers, left } = await alike(async (world) => {
          const reserved = [];
          for (const id of ["r_1", "r_2", "r_3"]) reserved.push(await reserve(world, id, key));
          await request(world, reserved[0]!, "OPEN");
          await request(world, reserved[1]!, "COMMITTED");
          await request(world, reserved[2]!, "ABORTED");
          await world.does(write("one", { keys: [other, key] }));
          await world.does(write("two"));
        });
        expect(answers).toEqual([{ tries: 2 }, { tries: 1 }]);
        expect(left.owner.reservations).toMatchObject([
          { reservation_id: "r_1", release_status: "ABORTED" },
          { reservation_id: "r_2", release_status: "COMMITTED" },
          { reservation_id: "r_3", release_status: "ABORTED" },
        ]);
        expect(left.owner.notes).toEqual([{ note: "one" }, { note: "two" }]);
      });

      it("waits for a request whose outcome nobody knows", async () => {
        const { answers, left } = await alike(async (world) => {
          const reserved = await reserve(world, "r_1", key);
          await world.does(write("no request"));
          await request(world, reserved, "OPEN");
          await world.does(write("no database", { consumer: undefined }));
          await world.does(write("no way there", { consumer: "nowhere" }));
          await world.does(write("another store", { consumer: "second" }));
          const restored = (as: string) =>
            world.pools.first.query("UPDATE event_configuration_store_identity SET incarnation = $1", [as]);
          await restored("three");
          await world.does(write("restored elsewhere"));
          await restored(first.incarnation);
          await world.does(write("one", { keys: [key, other] }));
        });
        const waits = { error: pending };
        expect(answers).toEqual([waits, waits, waits, waits, waits, { tries: 2 }]);
        expect(left.owner.notes).toEqual([{ note: "one" }]);
      }, 60_000);

      it("does not take the word of a request that names another decision", async () => {
        const set = (path: string, value: string) => `jsonb_set(binding, '{${path}}', '${value}')`;
        const bindings = [
          set("reservations,0,seal,version", "9"),
          set("reservations,0,target,price", "1.51"),
          set("reservations", "[]"),
          set("requestId", '""'),
          set("preparationDeadline", '"soon"'),
          set("preparationNotBefore", '"2098-12-31T00:00:00.000Z"'),
          "binding - 'target'",
          // The same number written another way, and an exact window that is over.
          set("reservations,0,target,price", "1.500"),
          `binding || '{"preparationNotBefore":"2026-01-01T00:00:00.000Z","preparationDeadline":"2026-01-01T00:01:00.000Z"}'`,
        ];
        const { answers } = await alike(async (world) => {
          for (const [number, binding] of bindings.entries()) {
            const own = ownerPredicateKey("policy", `acc_${number}`);
            await request(world, await reserve(world, `r_${number}`, own), "OPEN");
            await world.pools.first.query(
              `UPDATE event_request_terminals SET binding = ${binding} WHERE request_id = 'req_r_${number}'`,
            );
            await world.does(write(`${number}`, { keys: [own] }));
          }
        });
        const waits = Array.from({ length: 7 }, () => ({ error: pending }));
        expect(answers).toEqual([...waits, { tries: 2 }, { tries: 2 }]);
      });

      it("waits no more than 5 seconds for its lock", async () => {
        const { answers, left } = await alike((world) =>
          holding(world.pools.owner, `owner_stream:${key}`, () => world.does(write("one"))),
        );
        expect(answers).toEqual([{ error: timedOut }]);
        expect(left.owner.notes).toEqual([]);
      }, 60_000);

      it("changes a stock", async () => {
        const [item, allocation] = ["inventory.item-inv_1", "inventory.channel-stock-allocation-inv_1"] as const;
        const stock = (note: string) => write(note, { do: "stock", keys: [item, allocation, item] });
        const { answers, left } = await alike(async (world) => {
          await world.pools.owner.query(
            "INSERT INTO event_store_streams (stream_id, current_version, updated_at) VALUES ($1, 3, now()), ($2, 1, now())",
            [item, allocation],
          );
          await world.does(stock("one"));
          await request(world, await reserve(world, "r_1", item, 3), "OPEN");
          await reserve(world, "r_2", allocation, 1);
          await world.does(stock("two"));
          await world.does(stock("three"));
          await world.pools.owner.query(`UPDATE event_owner_stream_reservations
            SET status = 'RELEASED', release_status = 'ABORTED', released_at = now() WHERE status = 'OPEN'`);
          await world.does(stock("four"));
        });
        expect(answers).toEqual([
          { reserved: [], settled: [] },
          { reserved: [allocation, item], settled: [false, true] },
          { reserved: [allocation], settled: [false] },
          { reserved: [], settled: [] },
        ]);
        expect(left.owner.notes).toEqual([{ note: "four" }, { note: "one" }]);
      });

      it("is made by both runtimes at once", async () => {
        const notes = Array.from({ length: 8 }, (_, at) => `note ${at}`);
        const { left } = await sides.play(["typescript", "native"], async (world) => {
          await request(world, await reserve(world, "r_1", key), "OPEN");
          const answers = await Promise.all(notes.map((note) => world.does(write(note, { keys: [other, key] }))));
          for (const answer of answers) expect(answer).toEqual({ tries: expect.any(Number) as number });
        });
        expect(left.owner.notes).toEqual(notes.map((note) => ({ note })));
        expect(left.owner.reservations).toMatchObject([{ release_status: "ABORTED" }]);
        expect(left.owner.invalidations).toMatchObject([{ status: "APPLIED" }, { status: "APPLIED" }]);
      });
    });
  },
);

const refused = (why: string) => ({ error: `Configuration epoch: ${why}` });

const named = ({ storeId, incarnation }: ConfigurationConsumer): ConfigurationConsumer => ({ storeId, incarnation });

const recordsOf = ({ journals }: Left["owner"]) =>
  journals.map(({ record }) => JSON.parse(String(record)) as Readonly<{ kind: string }>);

const closures = (...parts: readonly (readonly ["lock" | "begin" | "install", Source, string])[]) => ({
  do: "closures" as const,
  parts: parts.map(([what, source, key]) => ({ do: what, source, key })),
});

/** The epochs of a source as the TypeScript keeps them. */
const epochsOf = (pools: World["pools"], { incarnation, routes, things: hasThings }: Source) =>
  createPostgresConfigurationEpochStore({
    pool: pools.owner,
    sourceIncarnation: incarnation,
    consumers: routes.map(({ url, ...identity }) => ({ identity, pool: pools[url] })),
    ...(hasThings && {
      readCanonicalCreation: async (client: PgQueryable, key: string) => {
        const { rows } = await client.query<{ epoch: string }>("SELECT epoch FROM things WHERE key = $1", [key]);
        const epoch = rows[0]?.epoch;
        if (epoch === undefined) return undefined;
        return { kind: "CREATED" as const, sourceIncarnation: incarnation, keyCreationEpoch: Number(epoch) };
      },
    }),
  });

const register = ({ pools }: World, source: Source, key: string, consumer: Source["routes"][number]) =>
  epochsOf(pools, source).registerConsumer(key, named(consumer));

async function created(world: World, source: Source, key: string, consumers: Source["routes"]) {
  await epochsOf(world.pools, source).open(key);
  for (const consumer of consumers) await register(world, source, key, consumer);
}

/** Writes a journal whose digests are right, whatever it tells. */
async function writeJournal(pool: Pool, of: "source" | "consumer", key: string, records: readonly JsonObject[]) {
  let digest = "0".repeat(64);
  for (const [at, record] of records.entries()) {
    const text = JSON.stringify(record);
    digest = createHash("sha256").update(digest).update(text).digest("hex");
    await pool.query(
      `INSERT INTO event_configuration_guard_history (role, key, sequence, record, digest)
        VALUES ($1, $2, $3, $4::json, $5)`,
      [of, key, at + 1, text, digest],
    );
  }
  await pool.query(
    "INSERT INTO event_configuration_journal_heads (role, key, sequence, digest) VALUES ($1, $2, $3, $4)",
    [of, key, records.length, digest],
  );
}

/** Reserves a predicate, or a stream at its version, for a request of the first store. */
async function reserve({ pools }: World, id: string, key: string, version = 0): Promise<ReserveOwnerStreamInput> {
  const input: ReserveOwnerStreamInput = {
    reservationId: id,
    operationId: `op_${id}`,
    ownerStreamId: key,
    purpose: "parity",
    resourceKey: key,
    consumer: { ...named(first), requestId: `req_${id}` },
    seal: { version, storeIncarnation: "own" },
    target: { price: 1.5, name: "\u00e9\u2028", tags: [null, 1e21, -0.1], b: { d: true, c: "" } },
    commandFingerprint: "f",
  };
  await withConfigurationEpochTransaction(pools.owner, (client) =>
    key.startsWith("predicate:")
      ? reserveOwnerPredicateInTransaction(client, input)
      : reserveOwnerStreamInTransaction(client, input),
  );
  return input;
}

/** The request a reservation is for, and what became of it. */
async function request({ pools }: World, reservation: ReserveOwnerStreamInput, status: RequestTerminal["status"]) {
  const { consumer, commandFingerprint, target } = reservation;
  await withConfigurationEpochTransaction(pools.first, (client) =>
    openRequestTerminalInTransaction(client, {
      consumerStoreId: consumer.storeId,
      consumerIncarnation: consumer.incarnation,
      requestId: consumer.requestId,
      commandFingerprint,
      target,
      reservations: [reservation],
      preparationDeadline: "2099-01-01T00:00:00.000Z",
    }),
  );
  await pools.first.query("UPDATE event_request_terminals SET status = $1 WHERE request_id = $2", [
    status,
    consumer.requestId,
  ]);
}

/** Has something done while another transaction holds a lock. */
async function holding<T>(pool: Pool, name: string, work: () => Promise<T>): Promise<T> {
  const holder = await pool.connect();
  try {
    await holder.query("BEGIN");
    await holder.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [name]);
    return await work();
  } finally {
    await holder.query("ROLLBACK");
    holder.release();
  }
}
const openPool = (url: string) => createPgPool(url, { max: connections }) as Pool;

async function openSides() {
  const url = new RegExp(
    `^postgresql://${clusterName}:[0-9a-f]{64}@127\\.0\\.0\\.1:[1-9]\\d{0,4}/${clusterName}$`,
    "u",
  ).test(clusterUrl ?? "")
    ? new URL(clusterUrl!)
    : null;
  const isAllowed = /^[0-9a-f]{64}$/u.test(marker ?? "") && isAbsolute(binary ?? "") && ["16", "18"].includes(major);
  if (!url || url.port === "5432" || !isAllowed) throw new Error("invalid native owner writes parity configuration");

  const closing: (() => unknown)[] = [];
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
      [clusterName, `owner-writes-native-parity:${marker}`, Number(major), role],
    );
    if (rows[0]?.fresh !== true) throw new Error("the parity cluster is not the fresh, marked one it must be");

    const password = randomBytes(32).toString("hex");
    await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
    const pools = {
      owner: await openDatabase("owner"),
      first: await openDatabase("first"),
      second: await openDatabase("second"),
      nowhere: openPool("postgresql://nobody:nothing@127.0.0.1:1/nowhere"),
    };
    closing.push(() => pools.nowhere.end());
    await pools.owner.query(`
      GRANT SELECT, INSERT ON event_configuration_store_identity, event_configuration_guard_history TO ${role};
      GRANT SELECT, INSERT, UPDATE ON event_configuration_journal_heads, event_owner_stream_invalidations TO ${role};
      GRANT SELECT, UPDATE ON event_owner_stream_reservations TO ${role};
      GRANT SELECT ON things, refused TO ${role};
      GRANT INSERT ON notes TO ${role};`);
    for (const pool of [pools.first, pools.second])
      await pool.query(`
        GRANT SELECT ON event_configuration_store_identity, refused TO ${role};
        GRANT SELECT, INSERT ON event_configuration_guard_history TO ${role};
        GRANT SELECT, INSERT, UPDATE ON event_configuration_journal_heads TO ${role};
        GRANT SELECT, UPDATE ON event_request_terminals TO ${role};`);

    const dir = await mkdtemp(join(tmpdir(), "owner-writes-native-parity-"));
    closing.push(() => rm(dir, { recursive: true, force: true }));
    const certificates = await createCertificates(dir);
    const proxy = await startTlsProxy(certificates.serverA, { host: "127.0.0.1", port: Number(url.port) });
    closing.push(proxy.close);
    const native = startNative(certificates.caA, (place) => {
      const own = new URL(url);
      own.username = role;
      own.password = password;
      own.hostname = "localhost";
      own.port = place === "nowhere" ? "1" : String(proxy.port);
      own.pathname = `/owner_writes_${place}`;
      own.search = String(
        new URLSearchParams({ sslmode: "verify-full", uselibpqcompat: "true", sslrootcert: certificates.caA }),
      );
      return own.href;
    });
    closing.push(native.end);

    const databases = ["owner", "first", "second"] as const;
    /** Plays a scenario from its beginning, with the runtimes doing its steps in turn. */
    const play = async (turns: readonly Runtime[], scenario: (world: World) => Promise<unknown>): Promise<Told> => {
      for (const place of databases)
        await pools[place].query(`TRUNCATE event_configuration_guard_history, event_configuration_journal_heads,
          event_configuration_store_identity, event_owner_stream_invalidations, event_owner_stream_reservations,
          event_request_terminals, event_store_streams, notes, refused, things CASCADE`);
      await initializeConfigurationConsumer(pools.owner, { storeId: "owner", incarnation: "own" });
      await initializeConfigurationConsumer(pools.first, named(first));
      await initializeConfigurationConsumer(pools.second, named(second));
      const answers: unknown[] = [];
      let step = 0;
      await scenario({
        pools,
        does: async (what) => {
          const at = step++;
          const runtime = turns[at % turns.length];
          const answer = neutral(await (runtime === "native" ? native.does(what) : inTypeScript(pools, what)));
          answers[at] = answer;
          return answer;
        },
      });
      const [owner, atFirst, atSecond] = await Promise.all(databases.map(leftIn));
      return withoutUuids({ answers, left: { owner: owner!, first: atFirst!, second: atSecond! } });
    };
    const leftIn = async (place: (typeof databases)[number]) => {
      const left = {} as Record<keyof typeof tables, Rows>;
      for (const name of Object.keys(tables) as (keyof typeof tables)[]) {
        const found = await pools[place].query<{ row: Rows[number] }>(
          `SELECT to_jsonb(t) AS row FROM (${tables[name]}) t ORDER BY t::text COLLATE "C"`,
        );
        left[name] = found.rows.map(({ row }) => row);
      }
      return left;
    };
    return { play, close };

    async function openDatabase(place: string) {
      await admin.query(`CREATE DATABASE owner_writes_${place}`);
      const own = new URL(url!);
      own.pathname = `/owner_writes_${place}`;
      const pool = openPool(own.href);
      closing.push(() => pool.end());
      await pool.query(eventCorePostgresSchemaSql);
      await pool.query(`
        CREATE TABLE notes (note text NOT NULL);
        CREATE TABLE things (key text PRIMARY KEY, epoch bigint NOT NULL);
        CREATE TABLE refused (kind text NOT NULL);
        CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF EXISTS (SELECT FROM refused WHERE kind = NEW.record ->> 'kind') THEN
            RAISE EXCEPTION 'this record is refused';
          END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER refuse BEFORE INSERT ON event_configuration_guard_history
          FOR EACH ROW EXECUTE FUNCTION refuse();`);
      return pool;
    }
  } catch (error) {
    await close();
    throw error;
  }
}

/** The example, which does one step after another. */
function startNative(ca: string, url: (place: Place) => string) {
  const running = spawn(binary!, [], {
    env: { PATH: process.env.PATH, DEPLOYMENT_ENVIRONMENT: "test", CHASE_SETS_DEV_POSTGRES_CA: ca },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const waiting: Readonly<{ resolve: (answer: unknown) => void; reject: (error: Error) => void }>[] = [];
  // Not by `readline`, for which U+2028 ends a line as well.
  let rest = "";
  running.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop()!;
    for (const line of lines) waiting.shift()?.resolve(JSON.parse(line));
  });
  running.on("exit", (code) => {
    for (const { reject } of waiting.splice(0)) reject(new Error(`the example ended with ${code}`));
  });
  return {
    does: (step: Step) => {
      const placed = JSON.stringify({ owner: "owner", ...step }, (name, value: unknown) =>
        ["owner", "consumer", "url"].includes(name) ? url(value as Place) : value,
      );
      return new Promise<unknown>((resolve, reject) => {
        waiting.push({ resolve, reject });
        running.stdin.write(`${placed}\n`);
      });
    },
    end: async () => {
      running.stdin.end();
      await vi.waitFor(() => expect(running.exitCode ?? running.signalCode).not.toBeNull(), 5_000);
    },
  };
}

async function inTypeScript(pools: World["pools"], step: Step): Promise<unknown> {
  const undone = () => createEventStoreError("concurrency_conflict", "undone");
  const { owner } = pools;
  try {
    switch (step.do) {
      case "closures": {
        const parts = step.parts.map((part) => ({ ...part, epochs: epochsOf(pools, part.source) }));
        return await withConfigurationEpochTransaction(owner, async (client) => {
          const answers: unknown[] = [];
          for (const { do: what, key, epochs } of parts) {
            const lock = "SELECT pg_advisory_xact_lock(hashtextextended('configuration_epoch:' || $1::text, 0))";
            if (what === "lock") await client.query(lock, [key]);
            else if (what === "begin") answers.push(await epochs.beginClosureInTransaction(client, key));
            else answers.push(await epochs.installClosureInTransaction(client, key));
          }
          if (step.undo) throw undone();
          return answers;
        });
      }
      case "drive":
        return await epochsOf(pools, step.source).driveClosure(step.key);
      case "identify":
        return await withConfigurationEpochTransaction(owner, async (client) => {
          await boundStep(client);
          await client.query(
            `INSERT INTO event_configuration_store_identity (singleton, store_id, incarnation) VALUES (true, $1, $2)
              ON CONFLICT DO NOTHING`,
            [step.store, randomUUID()],
          );
          const { rows } = await client.query<{ store_id: string; incarnation: string }>(
            "SELECT store_id, incarnation FROM event_configuration_store_identity WHERE singleton = true",
          );
          if (rows[0]?.store_id !== step.store)
            throw new ConfigurationEpochError("unknown or old consumer store incarnation");
          return { storeId: step.store, incarnation: rows[0].incarnation };
        });
      case "write": {
        let tries = 0;
        await withOwnerPredicateWrite(owner, step.consumer && pools[step.consumer], async (client) => {
          tries += 1;
          await client.query("INSERT INTO notes (note) VALUES ($1)", [step.note]);
          await enrollOwnerPredicateWriteInTransaction(client, step.keys);
          if (step.undo) throw undone();
        });
        return { tries };
      }
      case "stock":
        return await changeStock(owner, pools[step.consumer!], step.keys, step.note);
      case "name":
        return ownerPredicateKey(step.kind, ...step.keys);
      case "wait": {
        const held = await Promise.all(Array.from({ length: connections }, () => owner.connect()));
        try {
          return await withConfigurationEpochTransaction(owner, async () => null);
        } finally {
          for (const client of held) client.release();
        }
      }
    }
  } catch (error) {
    const { code, message } = error as Readonly<{ code?: string; message: string }>;
    // The server's limit is the same as the client's, so either may be first.
    if (code === "55P03" || code === "57014") return { error: timedOut };
    return { error: code === "concurrency_conflict" ? message : "the database" };
  }
}

/** One try of `transaction` in Inventory's `stock-reservations.ts`, and the settling after it. */
async function changeStock(owner: Pool, consumer: Pool, keys: readonly string[], note: string) {
  const isReady = new Error("ready for application");
  const protocol = createPostgresOwnerStreamReservationStore({
    ownerPool: owner,
    consumerPool: consumer,
    applyInvalidation: () => Promise.reject(isReady),
    applyInboundEvidence: () => Promise.reject(new Error("no evidence")),
  });
  const reserved = await withConfigurationEpochTransaction(owner, async (client) => {
    await client.query("SAVEPOINT work");
    await client.query("INSERT INTO notes (note) VALUES ($1)", [note]);
    await lockOwnerStreamInvalidationsInTransaction(client, keys);
    const open: string[] = [];
    for (const key of [...new Set(keys)].sort()) {
      const intent = await beginOwnerStreamInvalidationInTransaction(client, key);
      const { status } = await applyOwnerStreamInvalidationInTransaction(client, intent, async () => undefined);
      if (status !== "APPLIED") open.push(key);
    }
    if (open.length) await client.query("ROLLBACK TO SAVEPOINT work");
    for (const key of open) await beginOwnerStreamInvalidationInTransaction(client, key);
    return open;
  });
  const settled: boolean[] = [];
  for (const key of reserved) {
    const drive = protocol.driveInvalidation(key).then(({ status }) => status === "APPLIED");
    settled.push(
      await drive.catch((error: unknown) => {
        if (error === isReady) return true;
        throw error;
      }),
    );
  }
  return { reserved, settled };
}

/** Tells a closure in one form. What a database says of itself is not compared. */
function neutral(answer: unknown): unknown {
  if (Array.isArray(answer)) return answer.map(neutral);
  const closure = answer as Partial<ConfigurationClosureStatus> | null;
  if (closure?.topologyRevision === undefined) return answer;
  const { reason, permanent = false } = closure;
  const told = (text: string) => {
    if (/^(?:Configuration epoch: |consumer )/u.test(text)) return text;
    return /^canceling statement due to (?:lock|statement) timeout$/u.test(text) ? timedOut : "the database";
  };
  return { ...closure, permanent, reason: reason ? told(reason) : null };
}

function withoutUuids(told: Told): Told {
  const ids = new Map<string, string>();
  const text = JSON.stringify(told).replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gu, (id) => {
    ids.set(id, ids.get(id) ?? `<uuid ${ids.size + 1}>`);
    return ids.get(id)!;
  });
  return JSON.parse(text) as Told;
}
