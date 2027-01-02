import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import { atOnce, everyCaller, type Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import { holding, trap, until } from "./collections-failures";
import { send, type Ask } from "./compare";
import type { Side } from "./databases";
import type { Stored } from "./fulfillment-histories";
import { custodyOf, facilityWork, keepPictures, record, take } from "./fulfillment-evidence";
import {
  base,
  expected,
  facilities,
  fresh,
  open,
  openTracking,
  streamOf,
  unnamed,
  unnamedStream,
} from "./fulfillment-returns";
import * as held from "./identity-attempts";
import { ago, hour } from "./times";

const context = "fulfillment";
type Said = Readonly<Record<string, unknown>>;
type Refused = Readonly<{ error: Readonly<{ code: string; message: string }> }>;
type Changed = Readonly<{ version: number }>;

export const stored = (bench: Bench) => held.events(bench, "native", context);
const align = (bench: Bench) => held.align(bench, context);
const post = ({ at }: Bench, path: string, body: unknown, caller: CallerName = "platform admin") =>
  at(path, caller, { method: "POST", body });

/** What was written down wrong about a return. */
const wrong: Said = { facilityId: facilities.open, reason: " Asked for ", owner: "facility" };
/** Another field or several of a correction, or a body of its own. */
export const correct = (bench: Bench, of: number | string, change: Said | string = {}) =>
  post(
    bench,
    `${base}/${typeof of === "number" ? id("rsh", of) : encodeURIComponent(of)}/corrections`,
    typeof change === "string" ? change : { ...wrong, ...change },
  );
/** Which return a parcel belongs to. */
const reconcile = (bench: Bench, n: number, to: unknown, change: Said = {}) =>
  post(bench, `${base}/unidentified/${id("urp", n)}/reconcile`, {
    returnShipmentId: typeof to === "number" ? id("rsh", to) : to,
    reason: " The label was found ",
    ...change,
  });

/** Compares an answer that refuses, and looks at the code and the words of the native side. */
export async function refused(bench: Bench, name: string, status: number, code: string, words: string, ask: Ask) {
  const { native } = await bench.compare.same(name, status, ask);
  if (native.status === status) {
    const { error } = native.json<Refused>();
    const isRight = error.code === code && error.message.includes(words);
    bench.compare.note(name, isRight ? null : `is ${error.code}: ${error.message}`);
  }
  await align(bench);
}

const last = async ({ databases }: Bench, stream: string) => {
  const sql = "SELECT payload FROM event_store_events WHERE stream_id = $1 ORDER BY stream_version DESC LIMIT 1";
  return (await databases.on("native", context).query<{ payload: Said }>(sql, [stream])).rows[0]!.payload;
};

const failed = "correction_failed";
const notFound = ["not_found", "Return shipment was not found."] as const;

/** What a facility writes down about a return after it was taken in. */
export async function corrections(bench: Bench) {
  const { compare, at } = bench;
  const before = await stored(bench);
  for (const [name, of, change, status, code, words] of [
    // The return is looked for before anything else in the body is read.
    ["a list", open.ready, "[]", 404, ...notFound],
    ["a word", open.ready, '"x"', 404, ...notFound],
    ["no facility", open.ready, { facilityId: undefined, correctionId: "" }, 404, ...notFound],
    ["another facility", open.ready, { facilityId: facilities.busy }, 404, ...notFound],
    ["no such return", 9_999, {}, 404, ...notFound],
    ["an odd return", "🐉", {}, 404, ...notFound],
    ["a number two have", "parity-open-twice", {}, 404, ...notFound],
    ["an empty id", open.untaken, { correctionId: " " }, 400, "validation_failed", "is required"],
    ["a number for an id", open.untaken, { correctionId: 7 }, 400, "validation_failed", "is required"],
    ["a long id", open.untaken, { correctionId: "k".repeat(201) }, 400, "validation_failed", "200 characters"],
    ["an id with a zero byte", open.untaken, { correctionId: "a\0b" }, 400, "validation_failed", "cannot be used"],
    ["an id with a tab", open.untaken, { correctionId: "a\tb" }, 400, "validation_failed", "cannot be used"],
    // What the return is comes before what is said of it, and that before when.
    ["no history", open.bare, { owner: " ", reason: "" }, 400, failed, "requested first"],
    ["nobody's request", open.nobody, {}, 400, failed, "requested first"],
    ["one that is not there yet", open.untaken, { owner: " ", reason: "" }, 400, failed, "must be completed"],
    ["one asked for again", open.again, {}, 400, failed, "must be completed"],
    ["nothing new", open.early, { owner: "\u00a0", reason: "" }, 400, failed, "at least one field"],
    ["no reason", open.early, { reason: undefined }, 400, failed, "reason is required"],
    ["a blank reason", open.early, { reason: " \ufeff" }, 400, failed, "reason is required"],
    ["one that comes tomorrow", open.early, {}, 400, failed, "cannot be earlier"],
    ["one without a time", open.undated, {}, 400, failed, "cannot be earlier"],
    ["one with an odd time", open.misdated, {}, 400, failed, "cannot be earlier"],
    ["one of another remedy", open.other, {}, 400, failed, "must correlate"],
    // The version is compared only when the correction itself is right.
    ["an old version and no reason", open.ready, { expectedVersion: 1, reason: "" }, 400, failed, "reason"],
    ["an old version", open.ready, { expectedVersion: 1 }, 409, "stale_intake", "does not match"],
    ["a later version", open.ready, { expectedVersion: 3 }, 409, "stale_intake", "does not match"],
    ["the version before the first", open.ready, { expectedVersion: 0 }, 409, "stale_intake", "does not match"],
    ["a version below none", open.ready, { expectedVersion: -1 }, 409, "stale_intake", "does not match"],
    ["a huge version", open.ready, { expectedVersion: 1e300 }, 409, "stale_intake", "does not match"],
  ] as const satisfies readonly (readonly [string, number | string, Said | string, number, string, string])[])
    await refused(bench, `a correction with ${name}`, status, code, words, correct(bench, of, change));

  for (const [name, of, change] of [
    ["no body", open.ready, ""],
    ["no JSON", open.ready, "{"],
    ["null", open.ready, "null"],
    ["a facility nobody can read", open.ready, { facilityId: "\0" }],
    ["a reason that cannot be stored", open.ready, { reason: "a\0b" }],
    ["a history without its request's metadata", open.metadata, {}],
  ] as const) {
    await compare.same(`a correction with ${name}`, 500, correct(bench, of, change));
    await align(bench);
  }
  await compare.alone("a history with something new in it", "native", correct(bench, open.type), "front", 500);
  compare.note("what was refused", (await stored(bench)) === before ? null : "was stored");

  let version = 2;
  for (const [n, [name, change, says]] of (
    [
      ["an owner", {}, { owner: "facility", nextAction: null, custodyIdentifier: null }],
      ["the version there is", { expectedVersion: 3, correctionId: " first " }, { correctionId: "first" }],
      // A correction that is sent again without its version is another one.
      ["the same id again", { correctionId: "first" }, { correctionId: "first" }],
      ["no whole version", { expectedVersion: 1.5 }, {}],
      ["a word for a version", { expectedVersion: "1" }, {}],
      ["null for each", { correctionId: null, expectedVersion: null, nextAction: null }, { nextAction: null }],
      ["everything", { owner: " a ", nextAction: "\nb", custodyIdentifier: "c" }, { owner: "a", nextAction: "b" }],
      ["numbers", { owner: 1e21, nextAction: -0, custodyIdentifier: true }, { owner: "1e+21", nextAction: "0" }],
      ["lists", { owner: [1, null, ["a"]], reason: ["x", "y"] }, { owner: "1,,a", reason: "x,y" }],
      ["an object", { owner: {}, custodyIdentifier: " 🐉 " }, { owner: "[object Object]", custodyIdentifier: "🐉" }],
      ["the longest id", { correctionId: "k".repeat(200) }, {}],
      ["another facility's spaces", { facilityId: `\u00a0${facilities.open}\n` }, {}],
    ] as readonly (readonly [string, Said, Said])[]
  ).entries()) {
    const title = `a correction with ${name}`;
    const { native } = await compare.same(title, 200, correct(bench, open.ready, change), {
      door: n % 2 ? "back" : "front",
    });
    version += 1;
    const is = native.json<Changed>().version;
    compare.note(title, is === version ? null : `is version ${is}, not ${version}`);
    const { correction } = (await last(bench, streamOf(open.ready))) as Readonly<{ correction: Said }>;
    for (const [field, value] of Object.entries(says))
      compare.note(title, correction[field] === value ? null : `has ${field} ${JSON.stringify(correction[field])}`);
  }
  await compare.same("a correction by its number", 200, correct(bench, openTracking));
  await compare.same("a correction of one that ended", 200, correct(bench, open.ended));
  const { native } = await compare.same(
    "after the corrections",
    200,
    at(expected(open.ready, facilities.open), "platform admin"),
  );
  const now = native.json<Changed>().version;
  compare.note("after the corrections", now === version + 1 ? null : `is version ${now}, not ${version + 1}`);
}

const conflict = "reconciliation_conflict";

/** Which return a parcel without a name belongs to. */
export async function reconciliations(bench: Bench) {
  const { compare } = bench;
  const before = await stored(bench);
  const nowhere = "not expected at this facility";
  for (const [name, ask, status, code, words] of [
    ["no such parcel", reconcile(bench, 9_999, open.ready), 404, "not_found", "Unidentified package"],
    [
      "no such parcel and no body",
      post(bench, `${base}/unidentified/urp_none/reconcile`, "null"),
      404,
      "not_found",
      "Unidentified package",
    ],
    ["no return", reconcile(bench, unnamed.known, undefined), 409, conflict, nowhere],
    ["a list", post(bench, `${base}/unidentified/${id("urp", unnamed.known)}/reconcile`, []), 409, conflict, nowhere],
    ["another facility's return", reconcile(bench, unnamed.known, 1), 409, conflict, nowhere],
    ["another facility's parcel", reconcile(bench, 4, open.ready), 409, conflict, nowhere],
    ["a number two have", reconcile(bench, unnamed.known, "parity-open-twice"), 409, conflict, nowhere],
    ["no history", reconcile(bench, unnamed.bare, open.ready, { reason: "" }), 409, conflict, "recorded first"],
    ["another return", reconcile(bench, unnamed.done, open.held, { reason: "" }), 409, conflict, "another return"],
    ["no reason", reconcile(bench, unnamed.known, open.ready, { reason: undefined }), 409, conflict, "reason"],
    ["a blank reason", reconcile(bench, unnamed.known, open.ready, { reason: "\u3000" }), 409, conflict, "reason"],
  ] as const satisfies readonly (readonly [string, Ask, number, string, string])[])
    await refused(bench, `a parcel with ${name}`, status, code, words, ask);
  for (const [name, ask] of [
    ["no JSON", post(bench, `${base}/unidentified/${id("urp", 9_999)}/reconcile`, "{")],
    ["null", post(bench, `${base}/unidentified/${id("urp", unnamed.known)}/reconcile`, "null")],
    ["a return nobody can read", reconcile(bench, unnamed.known, "\0")],
    ["a reason that cannot be stored", reconcile(bench, unnamed.known, open.ready, { reason: "a\0b" })],
  ] as const) {
    await compare.same(`a parcel with ${name}`, 500, ask);
    await align(bench);
  }
  const odd = reconcile(bench, unnamed.type, open.ready);
  await compare.alone("a parcel with something new in its history", "native", odd, "front", 500);
  // The same return again is no change, whatever the reason.
  for (const door of ["front", "back"] as const) {
    const name = `a parcel that is reconciled already, ${door}`;
    const again = reconcile(bench, unnamed.done, open.ready, { reason: "" });
    const { native } = await compare.same(name, 200, again, { door });
    compare.note(name, native.json<Changed>().version === 2 ? null : native.text);
  }
  compare.note("what was refused", (await stored(bench)) === before ? null : "was stored");

  const byNumber = reconcile(bench, unnamed.known, ` ${openTracking} `);
  for (const [name, ask, door] of [
    ["by its number", byNumber, "front"],
    ["by its number again", byNumber, "back"],
    ["by its id", reconcile(bench, unnamed.known, open.ready), "front"],
  ] as const) {
    const { native } = await compare.same(`a parcel ${name}`, 200, ask, { door });
    const { version } = native.json<Changed>();
    compare.note(`a parcel ${name}`, version === 2 ? null : `is version ${version}`);
  }
  const { returnShipmentId, reason } = await last(bench, unnamedStream(unnamed.known));
  const isRight = returnShipmentId === id("rsh", open.ready) && reason === "The label was found";
  compare.note("a parcel by its number", isRight ? null : `is ${String(returnShipmentId)} for ${String(reason)}`);
}

/** Only who works at a facility may change something, and is told so before the body is read. */
export async function facilityStaff(bench: Bench) {
  keepPictures(bench);
  await everyCaller(bench, "return-intake.manage", [
    ["POST", `${base}/${id("rsh", open.ready)}/corrections`, 404],
    ["POST", `${base}/${id("rsh", open.untaken)}/corrections`, 400, { body: wrong }],
    ["POST", `${base}/${id("rsh", open.ready)}/corrections`, 500, { body: "{" }],
    ["POST", `${base}/unidentified/${id("urp", unnamed.known)}/reconcile`, 409],
    ["POST", `${base}/unidentified/${id("urp", 9_999)}/reconcile`, 404],
    ...facilityWork,
  ]);
}

const audit = {
  tenantId: "tnt_identity",
  audit: { performedByUserId: id("usr", 9), forAccountId: accounts.platform },
} as unknown as EventStoreContext;
const kinds = {
  corrected: "fulfillment.return-shipment.facility-intake-corrected.v1",
  reconciled: "fulfillment.unidentified-return-package.reconciled.v1",
  taken: "fulfillment.return-shipment.facility-intake-completed.v1",
  recorded: "fulfillment.unidentified-return-package.recorded.v1",
} as const;

/** Somebody else changes the same thing, or holds it for a moment. */
export async function facilityHeldUp(bench: Bench) {
  const { compare, databases } = bench;
  keepPictures(bench);
  const row = (stream: string) => (client: PgPoolClient) =>
    client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [stream]);
  const beside =
    (stream: string, version: number, [eventType, payload]: Stored) =>
    (client: PgPoolClient, side: Side) =>
      createPostgresEventStore({ pool: databases.on(side, context) }).appendToStreamsInTransaction(client, [
        {
          streamId: stream,
          expectedVersion: version,
          context: audit,
          events: [{ eventType, payload: payload as never }],
        },
      ]);
  const other: Stored = ["fulfillment.return-shipment.duplicate-intake-scan-observed.v1", {}];
  const taken: Stored = [
    kinds.taken,
    { returnShipmentId: id("rsh", fresh.overtaken), intake: { receivedAt: ago(hour), discrepancies: [] } },
  ];
  const ended: Stored = ["fulfillment.return-shipment.expired.v1", { reason: "x", expiredAt: ago(hour) }];
  const known: Stored = [
    kinds.recorded,
    { unidentifiedPackageId: id("urp", 50), facilityId: facilities.fresh, custodyIdentifier: custodyOf(50) },
  ];
  /** Another parcel is about to be stored with this one's custody identifier, or is not after all. */
  const custody = (n: number, other?: number) => async (client: PgPoolClient, side: Side) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('return_custody_identifier:' || $1::text, 0))", [
      custodyOf(n),
    ]);
    if (other === undefined) return;
    const payload = { ...known[1], unidentifiedPackageId: id("urp", other), custodyIdentifier: custodyOf(n) };
    await beside(unnamedStream(other), 0, [kinds.recorded, payload])(client, side);
  };
  const late = take(bench, fresh.ended, { disposition: "quarantine" });
  const first: Stored = [
    kinds.reconciled,
    { unidentifiedPackageId: id("urp", unnamed.overtaken), returnShipmentId: id("rsh", open.ready), reason: "First" },
  ];
  for (const [name, hold, ask, status] of [
    ["a correction that waits", row(streamOf(open.held)), correct(bench, open.held), 200],
    [
      "a correction another scan goes before",
      beside(streamOf(open.overtaken), 2, other),
      correct(bench, open.overtaken),
      409,
    ],
    ["a parcel that waits", row(unnamedStream(unnamed.held)), reconcile(bench, unnamed.held, open.ready), 200],
    [
      "a parcel somebody else reconciles first",
      beside(unnamedStream(unnamed.overtaken), 1, first),
      reconcile(bench, unnamed.overtaken, open.ready),
      409,
    ],
    ["a return that waits", row(streamOf(fresh.held)), take(bench, fresh.held), 200],
    [
      "a return that is taken in meanwhile",
      beside(streamOf(fresh.overtaken), 1, taken),
      take(bench, fresh.overtaken),
      200,
    ],
    ["a return that expires meanwhile", beside(streamOf(fresh.ended), 1, ended), late, 409],
    ["a parcel that is recorded meanwhile", beside(unnamedStream(50), 0, known), record(bench, 50), 201],
    ["a custody identifier that waits", custody(54), record(bench, 54), 201],
    ["a custody identifier another parcel gets meanwhile", custody(55, 56), record(bench, 55), 400],
  ] as const) {
    await held.blocking(
      bench,
      hold,
      async (release) => {
        const answer = compare.same(name, status, ask);
        await held.waiting(bench, context);
        await release();
        const { native } = await answer;
        const words = status === 409 ? '"stale_intake"' : status === 400 ? `Package ${id("urp", 56)} already has` : "";
        const isTold = native.text.includes(words);
        compare.note(name, isTold ? null : native.text);
      },
      context,
    );
    await align(bench);
    await compare.same(`${name}, again`, status === 409 ? 200 : status, ask);
    await align(bench);
  }
}

/** The host dies before or while a change is stored. */
export async function facilityCut(bench: Bench) {
  const { compare, databases } = bench;
  const native = databases.on("native", context);
  keepPictures(bench);
  for (const [name, request, write, other, version] of [
    ["a correction", correct(bench, open.cut, { expectedVersion: 2 }), held.inserted(kinds.corrected), 500, 3],
    ["the commit of a correction", correct(bench, open.lost), held.committing(kinds.corrected), 200, 4],
    ["a parcel", reconcile(bench, unnamed.cut, open.ready), held.inserted(kinds.reconciled), 500, 2],
    ["the commit of a parcel", reconcile(bench, unnamed.lost, open.ready), held.committing(kinds.reconciled), 200, 2],
    ["a return", take(bench, fresh.cut), held.inserted(kinds.taken), 500, 2],
    ["the commit of a return", take(bench, fresh.lost), held.committing(kinds.taken), 200, 3],
    ["a stray", record(bench, 51), held.inserted(kinds.recorded), 500, 1],
    ["the commit of a stray", record(bench, 52), held.committing(kinds.recorded), 201, 1],
  ] as const) {
    const isStored = other !== 500;
    const undo = [await trap(native, !isStored, write)];
    if (!isStored) undo.push(await trap(databases.on("typescript", context), true, write));
    await compare.alone(`the other side at ${name}`, "typescript", request, "front", other);
    await holding(native, async (caught) => {
      const answer = send(bench.native().port, request).then(
        ({ status }) => `answered ${status}`,
        () => null,
      );
      await caught();
      await bench.native().stop("SIGKILL");
      compare.note(`the caller of the host that died at ${name}`, await answer);
    });
    await until("the end of the write", async () => {
      const busy = await native.query<{ busy: boolean }>(
        "SELECT EXISTS (SELECT FROM pg_stat_activity WHERE usename = 'platform_api_native' AND datname = current_database() AND state <> 'idle') AS busy",
      );
      return busy.rows[0]?.busy === false;
    });
    for (const drop of undo) await drop();
    await bench.restart();
    await align(bench);
    const again = `${name} again`;
    const answers = await compare.same(again, name.endsWith("stray") ? 201 : 200, request);
    const is = answers.native.json<Changed>().version;
    compare.note(again, is === version ? null : `is version ${is}, not ${version}`);
  }
}

const crowded = 12;

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function facilityAtOnce(bench: Bench) {
  const { compare, databases } = bench;
  keepPictures(bench);
  const lengthOf = async (stream: string) => {
    const sql = "SELECT count(*) FROM event_store_events WHERE stream_id = $1";
    const { rows } = await databases.on("native", context).query<{ count: string }>(sql, [stream]);
    return Number(rows[0]!.count);
  };
  const must = (name: string, found: number, right: number) =>
    compare.note(name, found === right ? null : `${found}, not ${right}`);
  const crowd = (name: string, ask: Ask, status = 200) =>
    atOnce(
      bench,
      name,
      [status, 409],
      Array.from({ length: crowded }, () => ask),
    );
  const done = (answers: readonly Readonly<{ status: number }>[]) =>
    answers.filter(({ status }) => status === 200).length;
  for (let version = 2; version < 5; version += 1) {
    const name = "one version many times";
    must(name, done(await crowd(name, correct(bench, open.crowd, { expectedVersion: version }))), 1);
    must(name, await lengthOf(streamOf(open.crowd)), version + 1);
  }
  const name = "corrections without a version";
  const before = await lengthOf(streamOf(open.crowd));
  const made = done(await crowd(name, correct(bench, open.crowd)));
  compare.note(name, made > 0 ? null : "nobody was first");
  must(name, (await lengthOf(streamOf(open.crowd))) - before, made);
  await crowd("one parcel many times", reconcile(bench, unnamed.crowd, open.ready));
  must("one parcel many times", await lengthOf(unnamedStream(unnamed.crowd)), 2);
  // Whoever comes later sees that it was taken in. One that two others came before is told to ask again.
  const scans = done(await crowd("one return many times", take(bench, fresh.crowd)));
  must("one return many times", await lengthOf(streamOf(fresh.crowd)), 1 + scans);
  const { rows } = await databases
    .on("native", context)
    .query("SELECT FROM event_store_events WHERE stream_id = $1 AND event_type = $2", [
      streamOf(fresh.crowd),
      kinds.taken,
    ]);
  must("one return many times", rows.length, 1);
  await crowd("one stray many times", record(bench, 53), 201);
  must("one stray many times", await lengthOf(unnamedStream(53)), 1);
  const shared = "one custody identifier many times";
  const strays = Array.from({ length: crowded }, (_, n) =>
    record(bench, 60 + n, { custodyIdentifier: custodyOf(shared) }),
  );
  const answers = await atOnce(bench, shared, [201, 400], strays);
  must(shared, answers.filter(({ status }) => status === 201).length, 1);
  const first = answers.findIndex(({ status }) => status === 201);
  const isNamed = ({ status, text }: (typeof answers)[number]) =>
    status === 201 || text.includes(`Package ${id("urp", 60 + first)} already has`);
  compare.note(shared, answers.every(isNamed) ? null : "names another parcel");
  const { rows: holders } = await databases
    .on("native", context)
    .query("SELECT FROM event_store_events WHERE event_type = $1 AND payload->>'custodyIdentifier' = $2", [
      kinds.recorded,
      custodyOf(shared),
    ]);
  must(shared, holders.length, 1);
}
