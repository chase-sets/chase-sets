import { randomBytes } from "node:crypto";
import type { Bench } from "./bench";
import { strike, trap, type Caught } from "./collections-failures";
import type { Ask } from "./compare";
import { sides, type Side } from "./databases";
import {
  attemptOver,
  behind,
  believe,
  both,
  current,
  enqueue,
  expired,
  kept,
  line,
  observed,
  paired,
  requests,
  set,
  staging,
  trusting,
  type Grants,
  type Request,
} from "./operator-requests";
import { make, own } from "./operator-session";

type Row = Readonly<Record<string, unknown>>;
const path = `${own}/scope-observations/tcgplayer-set-names`;
const named = "x-catalog-observation-request-v2";
const nobodys = "00000000-0000-4000-8000-000000000001";
const schedule = "catalog_provider_refresh_schedule";

/** A set as TCGplayer lists it. */
const one = (setNameId: number, productLineId: number, more: Row = {}): Row => ({
  setNameId,
  categoryId: productLineId,
  name: `Set ${setNameId}`,
  cleanSetName: `Clean ${setNameId}`,
  urlName: `set-${setNameId}`,
  abbreviation: null,
  releaseDate: null,
  isSupplemental: false,
  active: true,
  ...more,
});
const list = (productLineId: number, sets: readonly unknown[], more: Row = {}): Row => ({
  contractVersion: 1,
  productLineId,
  observedAt: "2026-12-31T23:59:59.000Z",
  sets,
  ...more,
});
const few = list(1, [one(1, 1), one(2, 1)]);

const sending =
  (
    grants: Grants,
    body: unknown,
    requestOf?: (side: Side) => string,
    headers: Readonly<Record<string, string>> = staging,
  ) =>
  (side: Side): Ask => ({
    method: "POST",
    path,
    headers: {
      ...headers,
      authorization: `Bearer ${grants[side]}`,
      ...(requestOf ? { [named]: requestOf(side) } : {}),
    },
    body,
  });

/** What was kept of the sets, and everything that follows from that. */
async function sets(bench: Bench, name: string) {
  const { compare, databases } = bench;
  for (const [what, sql] of [
    [
      "options",
      `SELECT to_jsonb(o)::text AS row FROM ${observed} o
        ORDER BY unit_key, scope_kind, external_id COLLATE "C", language_code`,
    ],
    ["the schedule", `SELECT to_jsonb(s)::text AS row FROM ${schedule} s ORDER BY provider_key`],
    [
      "proposed records",
      `SELECT to_jsonb(p)::text AS row FROM catalog_scope_record_proposals p
        ORDER BY product_domain, scope_kind, name COLLATE "C", proposal_id`,
    ],
    [
      "mappings",
      `SELECT to_jsonb(e)::text AS row FROM event_store_events e
        WHERE stream_id LIKE 'catalog.provider-scope-mapping-%' ORDER BY global_position`,
    ],
  ] as const)
    await compare.rows(`${name}, ${what}`, (side) => databases.on(side, "catalog"), sql);
}

/** Asks for the names of a line's sets, and how each side is to call what answers that. */
async function asked(bench: Bench, name: string, grants: Grants, of: "magic" | "pokemon" = "magic") {
  await enqueue(bench, name, line(of));
  return given(bench, name, grants);
}
async function given(bench: Bench, name: string, grants: Grants) {
  const answers = await bench.compare.same(`${name} is asked for`, 200, (side) => current(grants[side]));
  const ids = Object.fromEntries(
    sides.map((side) => [side, answers[side].json<{ request: Request | null }>().request?.requestId ?? nobodys]),
  );
  bench.compare.note(`${name} is asked for`, ids.native === nobodys ? "nothing is" : null);
  return (side: Side) => ids[side]!;
}

/** Who may send something, and what is taken for a list of sets. */
export async function senders(bench: Bench) {
  const { compare } = bench;
  const grants = await paired(bench, "the grant of an extension that sends");
  const nobody = Object.fromEntries(
    sides.map((side) => [side, randomBytes(32).toString("base64url")]),
  ) as unknown as Grants;
  const refuses = (name: string, status: number, body: unknown) =>
    compare.same(name, status, sending(grants, body, undefined, {}));
  await compare.same("a list without a grant", 401, { method: "POST", path, body: few });
  await compare.same("a list with a grant nobody made", 401, sending(nobody, few));
  await compare.same("a bad list with a grant nobody made", 401, sending(nobody, "{"));
  for (const [name, id] of [
    ["in capitals", nobodys.replace("4", "A").toUpperCase()],
    ["that is none", "1"],
    ["that is empty", ""],
  ] as const)
    await compare.same(
      `an answer to a request ${name}`,
      400,
      sending(grants, few, () => id),
    );
  await compare.same(
    "an answer at no known address",
    403,
    sending(grants, few, () => nobodys),
  );
  await compare.same(
    "a bad answer at no known address",
    403,
    sending(grants, "{", () => nobodys),
  );

  const text = JSON.stringify(few);
  for (const [name, body] of [
    ["nothing", ""],
    ["half a body", text.slice(0, -1)],
    ["bytes that are no text", Buffer.concat([Buffer.from(text.slice(0, -1)), Buffer.from([0xff, 0x7d])])],
    ["two byte order marks", `\uFEFF\uFEFF${text}`],
    ["null", "null"],
    ["a list", "[]"],
    ["a failure without a request", { failure: "extension-unavailable" }],
    ["half a surrogate pair", text.replace("Set 1", "\\ud800")],
    ["a number no double holds", text.replace(`"setNameId":1,`, `"setNameId":1e999,`)],
    ["another version", { ...few, contractVersion: 2 }],
    ["a version in a text", { ...few, contractVersion: "1" }],
    ["one member more", { ...few, more: null }],
    ["one member less", { contractVersion: 1, productLineId: 1, sets: [one(1, 1)] }],
    ["a line in a text", { ...few, productLineId: "1" }],
    ["a time without its milliseconds", { ...few, observedAt: "2026-12-31T23:59:59Z" }],
    ["a day no month has", { ...few, observedAt: "2026-02-29T23:59:59.000Z" }],
    ["no set", list(1, [])],
    [
      "too many sets",
      list(
        1,
        Array.from({ length: 5_001 }, (_, at) => one(at + 1, 1)),
      ),
    ],
    ["a set of another line", list(1, [one(1, 2)])],
    ["a set twice", list(1, [one(1, 1), one(1, 1, { cleanSetName: "Other" })])],
    ["a name twice", list(1, [one(1, 1), one(2, 1, { cleanSetName: "Clean 1", active: false })])],
    ["a set with more", list(1, [one(1, 1, { more: 1 })])],
    ["a set that is half a number", list(1, [one(1.5, 1)])],
    ["a set beyond what is counted", list(1, [one(2_147_483_648, 1)])],
    ["a set without a name", list(1, [one(1, 1, { name: "" })])],
    ["a name that is too long", list(1, [one(1, 1, { name: "\u{1F0A1}".repeat(129) })])],
    ["a name with a null character", list(1, [one(1, 1, { cleanSetName: "a\0" })])],
    ["an address that is too long", list(1, [one(1, 1, { urlName: "u".repeat(161) })])],
    ["an abbreviation that is too long", list(1, [one(1, 1, { abbreviation: "a".repeat(33) })])],
    ["a release that is no day", list(1, [one(1, 1, { releaseDate: "2026-1-1" })])],
    ["a release at no hour", list(1, [one(1, 1, { releaseDate: "2026-01-01T24:00:00" })])],
    ["a release at no offset", list(1, [one(1, 1, { releaseDate: "2026-01-01T00:00:00+24:00" })])],
    ["a flag in a text", list(1, [one(1, 1, { active: "true" })])],
  ] as const)
    await refuses(`a list: ${name}`, 400, body);
  await refuses("a list of a line nobody wants", 422, list(82, [one(1, 82)]));
  await refuses("a bad list of a line nobody wants", 400, list(82, [one(1, 1)]));
  const most = 2 * 1024 * 1024;
  await refuses("a body as large as may be that is no list", 400, "[".padEnd(most, " "));
  await refuses("a body that is too large", 413, text.padEnd(most + 1, " "));
  await sets(bench, "after all that was refused");
}

/** Sets that nobody asked for, and sets that were seen before. */
export async function lists(bench: Bench) {
  const { compare } = bench;
  let grants = await paired(bench, "the grant of an extension that lists sets");
  const sends = async (name: string, body: unknown) => {
    await compare.same(name, 200, sending(grants, body, undefined, {}));
    await sets(bench, name);
  };
  const magic = [
    one(11, 1, { name: "Operator set", cleanSetName: "Operator Set" }),
    one(12, 1, { name: "OPX: Another Set", abbreviation: "OPX", releaseDate: "2026-02-03" }),
    one(13, 1, { name: "Third", abbreviation: "", releaseDate: "2026-02-03T04:05:06", isSupplemental: true }),
    one(14, 1, { name: "Fourth", releaseDate: "2026-02-03T04:05:06.789+01:00" }),
    one(15, 1, { name: "Gone", active: false }),
    one(16, 1, { name: " Spaced\u200b ", cleanSetName: " Spaced " }),
    one(17, 1, { name: "\u{1F0A1}".repeat(128), cleanSetName: "\u0001control" }),
  ];
  await sends("the sets of a game", list(1, magic));
  await sends("the same sets again", list(1, magic));
  await sends("one of them, called otherwise", list(1, [{ ...magic[1], name: "OPX: Renamed Set" }]));
  await sends("only sets that are gone", list(1, [one(18, 1, { active: false })]));
  await sends("sets of a game with sealed products", list(3, [one(21, 3), one(22, 3, { abbreviation: "PK" })]));
  await sends("sets of a game without", list(2, [one(31, 2)]));
  await sends("sets of the other two", list(68, [one(41, 68)]));
  await sends("sets of the last", list(71, [one(51, 71)]));
  await sends(
    "more than one statement keeps",
    list(
      1,
      Array.from({ length: 600 }, (_, at) => one(1_000 + at, 1)),
    ),
  );
  const text = JSON.stringify(list(1, [one(61, 1)]));
  await sends(
    "numbers with a point",
    text.replaceAll(":61,", ":61.0,").replace(`"contractVersion":1`, `"contractVersion":1e0`),
  );
  await sends("a byte order mark", `\uFEFF${text}`);
  await sends("a member twice", text.replace(`"name":"Set 61"`, `"name":"First","name":"Second"`));
  grants = await make(bench, "the next grant of that extension");
  await sends("the sets another grant sends", list(1, magic.slice(0, 2)));
}

/** What answers a request, once and again. */
export async function answers(bench: Bench) {
  const { compare } = bench;
  let grants = await paired(bench, "the grant of an extension that answers");
  await trusting(bench, async () => {
    const answer = (
      name: string,
      status: number,
      body: unknown,
      requestOf: (side: Side) => string,
      headers = staging,
    ) => compare.same(name, status, sending(grants, body, requestOf, headers));
    await answer("an answer nobody asked for", 409, few, () => nobodys);

    let request = await asked(bench, "a game", grants);
    await answer("an answer about another game", 409, list(3, [one(21, 3)]), request);
    await answer("an answer about a game nobody wants", 422, list(82, [one(1, 82)]), request);
    await answer("an answer that is no list", 400, {}, request);
    await answer("an answer with an unknown failure", 400, { failure: "other" }, request);
    await answer("an answer with a byte order mark", 400, `\uFEFF${JSON.stringify(few)}`, request);
    await answer("an answer from elsewhere", 409, few, request, behind("admin.chasesets.com"));
    await kept(bench, "before anything was answered");
    await answer("the answer", 200, few, request);
    await sets(bench, "the answer");
    await kept(bench, "once it was answered");
    await answer("the same answer again", 200, few, request);
    await answer("the same with other spaces", 409, JSON.stringify(few, null, 1), request);
    await answer("another answer", 409, { failure: "extension-unavailable" }, request);
    await sets(bench, "the same answer again");
    await kept(bench, "once it was answered again");

    for (const failure of ["provider-request-failed", "provider-response-unqualified", "extension-unavailable"]) {
      request = await asked(bench, `a game that is not listed, ${failure}`, grants);
      await answer(`no answer, ${failure}`, 200, { failure }, request);
      await answer(`no answer again, ${failure}`, 200, { failure }, request);
      await answer(`an answer after none, ${failure}`, 409, few, request);
      await kept(bench, `no answer, ${failure}`);
    }

    request = await asked(bench, "a game that takes too long", grants);
    await both(bench, attemptOver);
    await answer("an answer that took too long", 409, few, request);
    const again = await given(bench, "a game that took too long", grants);
    await answer("an answer to the first attempt", 409, few, request);
    await answer("an answer to the second attempt", 200, list(1, [one(1, 1), one(71, 1)]), again);
    await kept(bench, "after two attempts");

    request = await asked(bench, "a game nobody wants later", grants);
    await both(
      bench,
      `UPDATE catalog_scope_records SET lifecycle_status = 'retired' WHERE scope_record_id = 'csr_operator_magic'`,
    );
    await answer("an answer nobody wants any more", 409, list(1, [one(81, 1)]), request);
    await both(
      bench,
      `UPDATE catalog_scope_records SET lifecycle_status = 'active' WHERE scope_record_id = 'csr_operator_magic'`,
    );
    await answer("the same once more", 409, list(1, [one(81, 1)]), request);
    await sets(bench, "an answer nobody wants any more");
    await kept(bench, "an answer nobody wants any more");

    await enqueue(bench, "a set", set);
    request = await given(bench, "a set", grants);
    await answer("sets in place of products", 409, few, request);
    await both(bench, expired);
    await compare.same("nothing is asked for", 200, (side) => current(grants[side]));

    request = await asked(bench, "a game that another grant answers", grants, "pokemon");
    grants = await make(bench, "the grant of another extension");
    await answer("an answer with another grant", 409, list(3, [one(21, 3)]), request);
    await both(bench, expired);
    await compare.same("nothing is asked for again", 200, (side) => current(grants[side]));
    await kept(bench, "after all answers");
  });
}

/** What fails leaves nothing of it, and of many equal answers one is kept. */
export async function unkept(bench: Bench) {
  const { compare, databases } = bench;
  const grants = await paired(bench, "the grant of an extension whose sets cannot be kept");
  const write: Caught = { table: observed, on: `BEFORE INSERT OR UPDATE ON ${observed}`, when: "true" };
  const commit: Caught = {
    table: observed,
    kind: "CONSTRAINT",
    on: `AFTER INSERT OR UPDATE ON ${observed} DEFERRABLE INITIALLY DEFERRED`,
    when: "true",
  };
  const broken = async (name: string, caught: Caught, during: () => Promise<void>) => {
    const undo = await Promise.all(sides.map((side) => trap(databases.on(side, "catalog"), true, caught)));
    await during();
    for (const drop of undo) await drop();
    await sets(bench, name);
    await kept(bench, name);
  };
  const sets1 = (...ids: readonly number[]) =>
    list(
      1,
      ids.map((id) => one(id, 1)),
    );
  await trusting(bench, async () => {
    for (const [name, caught] of [
      ["sets that cannot be written", write],
      ["sets whose commit fails", commit],
    ] as const)
      await broken(name, caught, async () => {
        await compare.same(name, 503, sending(grants, sets1(91)));
      });
    const request = await asked(bench, "a game whose answer cannot be kept", grants);
    for (const [name, caught] of [
      ["an answer that cannot be written", write],
      ["an answer whose commit fails", commit],
    ] as const)
      await broken(name, caught, async () => {
        await compare.same(name, 503, sending(grants, sets1(92), request));
      });

    await strike(
      bench,
      "catalog",
      "an answer that is lost",
      sending(grants, sets1(92), request)("native"),
      write,
      false,
    );
    await believe(bench);
    const many = await Promise.all([0, 1, 2, 3, 4, 5].map(() => compare.ask(sending(grants, sets1(92), request))));
    for (const side of sides) {
      const told = new Set(many.map((answers) => `${answers[side].status} ${answers[side].text}`));
      compare.note(
        `many equal answers, ${side}`,
        told.size === 1 && many[0]![side].status === 200 ? null : [...told].join(", "),
      );
    }
    await sets(bench, "many equal answers");
    await kept(bench, "many equal answers");

    // Whoever keeps what an extension saw has a lock of their own.
    const clients = await Promise.all(sides.map((side) => databases.on(side, "catalog").connect()));
    try {
      for (const client of clients) await client.query("SELECT pg_advisory_lock(84518451)");
      await compare.same("sets whose turn does not come", 503, sending(grants, sets1(93)));
    } finally {
      for (const client of clients) {
        await client.query("SELECT pg_advisory_unlock(84518451)");
        client.release();
      }
    }
    await sets(bench, "sets whose turn does not come");
  });
}
