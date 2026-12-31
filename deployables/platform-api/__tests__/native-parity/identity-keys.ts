import { createHash } from "node:crypto";
import type { PgPoolClient } from "@chase-sets/event-core-postgres";
import { atOnce, type Bench } from "./bench";
import { accounts, id, refusal, type CallerName } from "./callers";
import { trap, type Caught } from "./collections-failures";
import type { Answer, Answers, Ask } from "./compare";
import { sides, type Side } from "./databases";
import { keys } from "./identity-access";
import {
  align,
  blocking,
  both,
  broken,
  committing,
  conflict,
  events,
  inserted,
  invalid,
  isNew,
  isOld,
  keyOf,
  look,
  nothing,
  receipt,
  refusedFor,
  same,
  struck,
  unknown,
  waiting,
  type Told,
} from "./identity-attempts";
import { key, managingAgent, platformAgent, user } from "./identity-fixtures";

const staff: CallerName = "platform admin";
const own = id("usr", 1);
/** The key of an attempt for a word of up to six letters, which none of the other changes has. */
const attemptOf = (word: string) => keyOf(word).replace("0f8f", "1f8f");
const make = "action=create-api-key";
const created = "identity.api-key.created";
const proved = "identity.api-key.verifier-recorded";

type Said = Told &
  Readonly<{
    current?: Readonly<{ id: string; status: string }>;
    id?: string;
    version?: number;
    status?: string;
    secret?: string;
    secretState?: string;
    keyPrefix?: string;
  }>;
/** What is asked of each side, which may be about what that side made. */
type Of = (side: Side) => string;

const post = (
  { at }: Bench,
  path: string,
  { caller = "owner", attempt, body = {} }: Readonly<{ caller?: CallerName; attempt?: string; body?: unknown }> = {},
): Ask =>
  at(`${keys}${path}`, caller, {
    method: "POST",
    body,
    ...(attempt === undefined ? {} : { headers: { "Idempotency-Key": attempt } }),
  });

const hashed = (text: string) => createHash("sha256").update(text).digest("hex");
const secretOf = (answer: Answer) => answer.json<Said>().secret ?? "";
const idOf = (answer: Answer) => {
  const said = answer.json<Said>();
  return said.id ?? said.current!.id;
};

type Row = Readonly<{ user_id: string; key_prefix: string; secret_hash: string }>;
const rowOf = async ({ databases }: Bench, side: Side, one: string) =>
  (
    await databases
      .on(side, "identity")
      .query<Row>("SELECT user_id, key_prefix, secret_hash FROM identity_api_key_secrets WHERE api_key_id = $1", [one])
  ).rows[0];

/** Each side told a secret nobody can guess, and keeps what proves that one and nothing more of it. */
async function kept(bench: Bench, name: string, answers: Answers, whose: string = own) {
  const { compare, databases } = bench;
  for (const side of sides) {
    const [one, secret] = [idOf(answers[side]), secretOf(answers[side])];
    const title = `${name}, on the side of ${side}`;
    compare.note(title, /^key_[0-9a-f]{36}$/u.test(secret) ? null : "is told in another form");
    const row = await rowOf(bench, side, one);
    const isKept =
      row?.user_id === whose && row.key_prefix === secret.slice(0, 12) && row.secret_hash === hashed(secret);
    compare.note(title, isKept ? null : "is not what is kept");
    const last = await databases.on(side, "identity").query<{ proof: string }>(
      `SELECT payload->>'secretHash' AS proof FROM event_store_events
          WHERE stream_id = $1 AND event_type = '${proved}' ORDER BY stream_version DESC LIMIT 1`,
      [`identity.api-key-${one}`],
    );
    compare.note(title, last.rows[0]?.proof === hashed(secret) ? null : "is not what its stream says");
  }
}

/** Whoever asks again is told that nobody can tell the secret any more. */
const again = async (bench: Bench, name: string, ask: Parameters<typeof both>[3], door: "front" | "back" = "front") => {
  const { native } = await both(bench, name, 200, ask, isOld, door);
  const { secret, secretState } = native.json<Said>();
  const isGone = secret === undefined && secretState === "committed-secret-unrecoverable";
  bench.compare.note(name, isGone ? null : "says otherwise what became of the secret");
};

/** Without a key of an attempt, and the version and status that came of it. */
async function plainly(
  bench: Bench,
  name: string,
  status: number,
  ask: Ask | ((side: Side) => Ask),
  [version, is, stored]: readonly [version?: number, is?: string, stored?: number] = [],
  door: "front" | "back" = "front",
) {
  const { compare } = bench;
  const before = await events(bench);
  const answers = await compare.same(name, status, ask, { door });
  const added = (await events(bench)) - before;
  compare.note(name, added === (stored ?? 0) ? null : `stored ${added}`);
  if (version === undefined) return answers;
  const said = answers.native.json<Said>();
  compare.note(name, said.version === version && said.status === is ? null : `is ${said.version} ${said.status}`);
  return answers;
}

/** A program signs in with what each side told. */
const signs = (
  bench: Bench,
  name: string,
  status: number,
  secret: (side: Side) => unknown,
  door: "front" | "back" = "front",
) =>
  plainly(
    bench,
    `signing in with ${name}`,
    status,
    (side) => post(bench, "/resolve", { body: { secret: secret(side) } }),
    [undefined, undefined, status === 200 ? 1 : 0],
    door,
  );

export async function refused(bench: Bench) {
  const { compare } = bench;
  const before = await events(bench);
  const attempt = attemptOf("none");
  const good = { userId: own, name: "A Program" };
  const asked = (body: unknown, one: string = attempt, caller: CallerName = "owner") =>
    post(bench, "", { attempt: one, body, caller });
  const safely = refusedFor("interruption-safe-client-required");
  const forbidden = refusedFor("authorization_forbidden");
  for (const [name, status, ask, expected] of [
    ["no JSON", 500, asked("{"), {}],
    ["no JSON and no key of an attempt", 500, asked("{", ""), {}],
    ["an empty key of an attempt", 400, asked(good, ""), safely],
    ["a key of an attempt of another kind", 400, asked(good, id("att", 1)), safely],
    ["null", 400, asked("null"), invalid],
    ["a list", 400, asked([]), invalid],
    ["a number for a name", 400, asked({ ...good, name: 7 }), invalid],
    ["a secret of their own", 400, asked({ ...good, secret: "key_mine" }), invalid],
    ["a name that is too long", 400, asked({ ...good, name: "x".repeat(1_001) }), invalid],
    ["nobody", 400, asked({ ...good, userId: null }), invalid],
    ["an account", 400, asked({ ...good, userId: accounts.owner }), invalid],
    ["a user whose id is too long", 400, asked({ ...good, userId: `usr_${"1".repeat(97)}` }), invalid],
    ["somebody else", 403, asked({ ...good, userId: id("usr", 3) }), forbidden],
    ["somebody else, by staff", 403, asked(good, attempt, staff), forbidden],
  ] as const)
    await same(bench, `a key for ${name}`, status, ask, expected);
  await same(bench, "what came of a key that was not made", 200, look(bench, attempt, make), nothing);

  for (const what of ["rotate", "revoke"]) {
    const to = (one: string, tried: string = attempt) => post(bench, `/${one}/${what}`, { attempt: tried, body: "{" });
    const state = conflict(what === "rotate" ? "conflict" : "owner-state-conflict");
    for (const [name, status, ask, expected] of [
      ["the id of a user", 400, to(user.wren), {}],
      ["the id of a user and an empty key of an attempt", 400, to(user.wren, ""), {}],
      ["an empty key of an attempt", 400, to(key.nobody, ""), safely],
      ["an id that is too long", 400, to(`key_${"1".repeat(97)}`), invalid],
      ["nobody's key", 409, to(key.nobody), state],
      ["one without a stream", 409, to(key["old, without a stream"]), state],
      ["one that ended and has no stream", 409, to(key.revoked), state],
      ["somebody else's", 403, to(key["Wren's"]), forbidden],
    ] as const)
      await same(bench, `${what}: ${name}`, status, ask, expected);
    const asked = look(bench, attempt, `action=${what}-api-key&target=${key.nobody}`);
    await same(bench, `what came of ${what}`, 200, asked, nothing);
  }
  for (const [name, query] of [
    ["one that is made and named", `${make}&target=${key.nobody}`],
    ["one made anew that is not named", "action=rotate-api-key"],
    ["one that ended and is a user", `action=revoke-api-key&target=${user.wren}`],
  ] as const)
    await same(bench, `what came of ${name}`, 200, look(bench, attempt, query), nothing);
  const after = await events(bench);
  compare.note("keys that are refused", after === before ? null : `stored ${after - before}`);
}

export async function made(bench: Bench) {
  const { compare } = bench;
  const [first, second, third, fourth] = ["key 1", "key 2", "key 3", "key 4"].map(attemptOf) as [
    string,
    string,
    string,
    string,
  ];
  const good = { userId: ` ${own}`, name: " A Program\u00a0" };
  const ask = post(bench, "", { attempt: first, body: good });
  const one = await both(bench, "a key", 200, ask, { ...isNew, destination: undefined });
  await kept(bench, "a key", one);
  const [made, path] = [idOf(one.native), `/${idOf(one.native)}`];
  compare.note("a key", made === idOf(one.typescript) ? null : "has an id of its own on each side");
  compare.note("a key", one.native.json<Said>().current!.version === 2 ? null : "has another version");
  for (const door of ["front", "back"] as const) {
    await again(bench, `a key that is asked for again, ${door}`, ask, door);
    await again(bench, `what came of a key, ${door}`, look(bench, first, make), door);
    const other = post(bench, "", { attempt: first, body: { ...good, name: "Another" } });
    const another = conflict("attempt-hash-conflict");
    await same(bench, `the same attempt with another name, ${door}`, 409, other, another, door);
    const elsewhere = post(bench, `${path}/rotate`, { attempt: first });
    await same(bench, `the same attempt for something else, ${door}`, 403, elsewhere, {}, door);
    const stranger = look(bench, first, make, "stranger");
    await same(bench, `what came of a key, to a stranger, ${door}`, 200, stranger, nothing, door);
  }
  await signs(bench, "a key", 200, (side) => secretOf(one[side]));

  const anew = post(bench, `${path}/rotate`, { attempt: second });
  const next = await both(bench, "a key made anew", 200, anew, { ...isNew, destination: undefined }, "back");
  await kept(bench, "a key made anew", next);
  compare.note("a key made anew", next.native.json<Said>().current!.version === 5 ? null : "has another version");
  await again(bench, "a key made anew, again", anew);
  await again(bench, "what came of it", look(bench, second, `action=rotate-api-key&target=${made}`));
  await signs(bench, "the secret of before", 401, (side) => secretOf(one[side]));
  await signs(bench, "the secret of now", 200, (side) => secretOf(next[side]), "back");

  const end = post(bench, `${path}/revoke`, { attempt: third, body: "{" });
  const { native: ended } = await both(bench, "a key that ends", 200, end, isNew);
  const now = ended.json<Said>().current!;
  compare.note("a key that ends", now.version === 7 && now.status === "revoked" ? null : JSON.stringify(now));
  await same(bench, "a key that ends, again", 200, end, isOld, "back");
  await same(bench, "a key that ends twice", 200, post(bench, `${path}/revoke`, { attempt: fourth }), isNew);
  const late = post(bench, `${path}/rotate`, { attempt: attemptOf("key 5") });
  await same(bench, "a key made anew after its end", 409, late, conflict("conflict"));
  await signs(bench, "the secret of a key that ended", 401, (side) => secretOf(next[side]));
  await again(bench, "a key that is asked for again after its end", ask);
  for (const side of sides)
    compare.note(`what is kept of a key that ended by ${side}`, (await rowOf(bench, side, made)) ? "is there" : null);

  // Neither whose nor a name has to be said.
  for (const [n, body] of [{}, { userId: own, name: null }, { userId: own, name: " " }].entries()) {
    const name = `a key of no name, ${n}`;
    await kept(
      bench,
      name,
      await both(bench, name, 200, post(bench, "", { attempt: attemptOf(`none ${n}`), body }), isNew),
    );
  }
  await bench.sync();
  await compare.same("a key after all", 200, bench.at(`${keys}${path}`, "owner"));
  await compare.same("the keys after all", 200, bench.at(keys, "owner"));
}

/** What only the TypeScript takes for an error of its own. */
async function apart(bench: Bench, name: string, ask: Ask, wanted: readonly [typescript: number, native: number]) {
  for (const [n, side] of sides.entries()) await bench.compare.alone(name, side, ask, "front", wanted[n]);
  await align(bench);
}

export async function plain(bench: Bench) {
  const { compare } = bench;
  const good = { userId: own, name: " Made Plainly " };
  const ask = (body: unknown, caller: CallerName = "owner") => post(bench, "", { body, caller });
  for (const [name, status, request] of [
    ["no JSON", 500, ask("{")],
    ["a list", 400, ask([])],
    ["nobody", 400, ask({ name: "x" })],
    ["an account", 400, ask({ ...good, userId: accounts.owner })],
    ["somebody else", 403, ask({ ...good, userId: id("usr", 2) })],
    ["somebody who is not there", 403, ask({ ...good, userId: user.nobody })],
    ["somebody who is not there, by staff", 404, ask({ userId: user.nobody }, staff)],
  ] as const)
    await plainly(bench, `a key without an attempt for ${name}`, status, request);
  await apart(bench, "a key of null", ask("null"), [500, 400]);
  for (const name of [undefined, null, 7, "a\0b"])
    await apart(bench, `a key called ${JSON.stringify(name)}`, ask({ ...good, name }), [500, 400]);

  const one = await plainly(bench, "a key without an attempt", 201, ask(good), [2, "active", 2]);
  await kept(bench, "a key without an attempt", one);
  const other = ask({ ...good, name: "" }, staff);
  const two = await plainly(bench, "a key by staff, without a name", 201, other, [2, "active", 2], "back");
  await kept(bench, "a key by staff, without a name", two);

  const to =
    (what: string, of: Of, caller: CallerName = "owner") =>
    (side: Side) =>
      post(bench, `/${of(side)}/${what}`, { caller, body: "{" });
  const [first, second]: Of[] = [(side) => idOf(one[side]), (side) => idOf(two[side])];
  for (const what of ["rotate", "revoke"]) {
    for (const [name, status, of, caller] of [
      ["the id of a user", 400, () => user.wren, "owner"],
      ["nobody's", 404, () => key.nobody, staff],
      ["one whose row is still to come", 404, first!, "owner"],
      ["somebody else's", 403, () => key["a stranger's"], "owner"],
      ["one without a stream", 400, () => key["old, without a stream"], "owner"],
      ["one that ended and has no stream", 400, () => key.revoked, staff],
    ] as const)
      await plainly(bench, `${what} without an attempt: ${name}`, status, to(what, of, caller));
  }
  await bench.sync();
  await plainly(bench, "made anew by a stranger", 403, to("rotate", first!, "stranger"));
  const next = await plainly(bench, "made anew", 200, to("rotate", first!), [4, "active", 2]);
  await kept(bench, "made anew", next);
  await signs(bench, "what was made before", 401, (side) => secretOf(one[side]));
  await signs(bench, "what is made anew", 200, (side) => secretOf(next[side]));
  const last = await plainly(bench, "made anew by staff", 200, to("rotate", first!, staff), [7, "active", 2], "back");
  await kept(bench, "made anew by staff", last);
  // One whose stream does not say what proves it.
  const old = await plainly(
    bench,
    "an old one, made anew",
    200,
    to("rotate", () => key["Wren's"], staff),
    [3, "active", 2],
  );
  await kept(bench, "an old one, made anew", old, user.wren);

  await plainly(bench, "one that ends", 200, to("revoke", first!), [8, "revoked", 1]);
  for (const what of ["rotate", "revoke"])
    await plainly(bench, `${what} once it ended`, 400, to(what, first!), [], "back");
  await plainly(bench, "one that ends by staff", 200, to("revoke", second!, staff), [3, "revoked", 1], "back");
  await bench.sync();
  await plainly(bench, "revoked once its row says so", 400, to("revoke", first!));
  for (const side of sides) {
    const row = await rowOf(bench, side, first!(side));
    compare.note(`what is kept of one that ended by ${side}`, row ? "is there" : null);
  }
  await compare.same("a key that ended", 200, (side) => bench.at(`${keys}/${first!(side)}`, "owner"));
}

export async function resolved(bench: Bench) {
  const { compare, databases } = bench;
  const one = await plainly(
    bench,
    "a key to sign in with",
    201,
    post(bench, "", { body: { userId: own, name: "Signs In" } }),
    [2, "active", 2],
  );
  const secret: Of = (side) => secretOf(one[side]);
  for (const door of ["front", "back"] as const) {
    await signs(bench, `a key, ${door}`, 200, secret, door);
    for (const [name, given] of [
      ["the start of it", (side) => secret(side).slice(0, 12)],
      ["another end", (side) => `${secret(side).slice(0, -1)}${secret(side).endsWith("0") ? "1" : "0"}`],
      ["more than it", (side) => `${secret(side)}0`],
      ["a space before it", (side) => ` ${secret(side)}`],
      ["its digest", (side) => hashed(secret(side))],
      ["capitals", (side) => secret(side).toUpperCase()],
      ["nothing", () => ""],
      ["a number", () => 7],
      ["null", () => null],
      ["what nobody has", () => `key_${"0".repeat(36)}`],
      ["what proves another", () => "5e".repeat(32)],
    ] as const satisfies readonly (readonly [string, (side: Side) => unknown])[])
      await signs(bench, `${name}, ${door}`, 401, given, door);
  }
  const ask = (body: unknown) => post(bench, "/resolve", { body });
  await plainly(bench, "signing in without a word", 401, ask({}));
  await plainly(bench, "signing in with a list", 401, ask([]));
  await plainly(bench, "signing in with no JSON", 500, ask("{"));
  await apart(bench, "signing in with a body of null", ask("null"), [500, 401]);
  await apart(bench, "signing in with the character NUL", ask({ secret: "key_\0" }), [500, 401]);

  // The table may keep what was so before the stream went on.
  await bench.sync();
  await compare.same("a key that was used", 200, (side) => bench.at(`${keys}/${idOf(one[side])}`, "owner"));
  const before = new Map<Side, Row>();
  for (const side of sides) before.set(side, (await rowOf(bench, side, idOf(one[side])))!);
  const anew = (side: Side) => post(bench, `/${idOf(one[side])}/rotate`);
  const next = await plainly(bench, "a key to sign in with, made anew", 200, anew, [6, "active", 2]);
  const set = async (side: Side, { key_prefix, secret_hash }: Pick<Row, "key_prefix" | "secret_hash">) =>
    databases
      .on(side, "identity")
      .query("UPDATE identity_api_key_secrets SET key_prefix = $2, secret_hash = $3 WHERE api_key_id = $1", [
        idOf(one[side]),
        key_prefix,
        secret_hash,
      ]);
  for (const side of sides) await set(side, before.get(side)!);
  await signs(bench, "a secret the table still keeps", 401, secret);
  await signs(bench, "a secret the table does not keep yet", 401, (side) => secretOf(next[side]));
  const now = (side: Side) => secretOf(next[side]);
  // One that begins as the key does now, and is not the one its stream says.
  const like = (side: Side) => `${now(side).slice(0, 12)}${"0".repeat(28)}`;
  for (const side of sides) await set(side, { key_prefix: now(side).slice(0, 12), secret_hash: hashed(like(side)) });
  await signs(bench, "a secret the stream does not say", 401, like);
  for (const side of sides) await set(side, { key_prefix: now(side).slice(0, 12), secret_hash: "x" });
  await signs(bench, "what is kept as no digest", 401, now);
  for (const side of sides) await set(side, { key_prefix: now(side).slice(0, 12), secret_hash: hashed(now(side)) });
  await signs(bench, "a secret both say", 200, now);
}

export async function callers(bench: Bench) {
  const { compare, fixture } = bench;
  const mine = ["owner", "owner by bearer", "owner beside cookies nobody can decode", managingAgent];
  for (const [n, [name, caller]] of Object.entries(fixture.callers).entries()) {
    const who = name as CallerName;
    const refusedBy = refusal(caller, "security.manage");
    for (const [path, status, body] of [
      ["", name === staff ? 404 : 403, { userId: user.nobody, name: "x" }],
      [`/${key.nobody}/rotate`, 404, {}],
      [`/${key.nobody}/revoke`, 404, {}],
      ["/resolve", 401, {}],
    ] as const)
      await compare.same(
        `POST ${keys}${path} by ${name}`,
        refusedBy ?? status,
        post(bench, path, { caller: who, body }),
      );
    const attempt = attemptOf(`by ${n}`);
    const status = refusedBy ?? (mine.includes(name) ? 200 : 403);
    const body = { userId: own, name: `By ${n}` };
    const answers = await both(bench, `a key by ${name}`, status, post(bench, "", { caller: who, attempt, body }));
    if (status === 200) await kept(bench, `a key by ${name}`, answers);
    await same(
      bench,
      `what came of it, to ${name}`,
      caller.may === null ? 401 : 200,
      look(bench, attempt, make, who),
      status === 200 ? isOld : caller.may === null ? {} : nothing,
    );
  }
  compare.note(
    "staff's agent",
    refusal(fixture.callers[platformAgent as CallerName], "security.manage") && "may not try",
  );
}

export async function damaged(bench: Bench) {
  const { compare } = bench;
  const attempt = attemptOf("broken");
  const ask = post(bench, "", { attempt, body: { userId: own, name: "Broken" } });
  const one = await both(bench, "a key before the damage", 200, ask, isNew);
  const anew = post(bench, `/${idOf(one.native)}/rotate`);
  await bench.sync();
  const each = async (name: string, status: number, expected: Partial<Told>) => {
    for (const door of ["front", "back"] as const) {
      await same(bench, `a key with ${name}, ${door}`, status, ask, expected, door);
      await same(bench, `what came of it with ${name}, ${door}`, 200, look(bench, attempt, make), expected, door);
    }
  };
  const short = "jsonb_set(payload, '{secretHash}', '\"5e\"')";
  for (const [name, what, column, value] of [
    ["a receipt that says more", 2, "payload", "payload || '{\"more\": 1}'"],
    ["a receipt of another version", 2, "payload", "jsonb_set(payload, '{committedVersion}', '1')"],
    ["a receipt of one event", 2, "payload", "payload #- '{events,1}'"],
    ["a receipt somebody else made", 2, "performed_by_user_id", `'${id("usr", 3)}'`],
    ["another name than the one proven", 1, "payload", 'payload || \'{"name": "Other"}\''],
    ["another start", 1, "payload", 'payload || \'{"keyPrefix": "key_00000000"}\''],
    ["another proof", 0, "payload", `jsonb_set(payload, '{secretHash}', '"${"5e".repeat(32)}"')`],
    ["a proof that is none", 0, "payload", short],
    ["a proof nobody knows", 0, "event_type", "'identity.api-key.proved'"],
  ] as const)
    await broken(bench, what, column, value, () => each(name, 503, unknown));
  // Whose a key is is asked before its receipt is read.
  const another = `payload || '{"userId": "${id("usr", 3)}"}'`;
  await broken(bench, 1, "payload", another, async () => {
    for (const door of ["front", "back"] as const) {
      const forbidden = refusedFor("authorization_forbidden");
      await same(bench, `a key with another owner, ${door}`, 403, ask, forbidden, door);
      await same(bench, `what came of it with another owner, ${door}`, 200, look(bench, attempt, make), nothing, door);
    }
  });
  const secret = (side: Side) => ({ secret: secretOf(one[side]) });
  await broken(bench, 0, "payload", short, async () => {
    const before = await events(bench);
    await compare.alone("a key nobody can read, made anew", "native", anew, "front", 500);
    const resolve = post(bench, "/resolve", { body: secret("native") });
    await compare.alone("a key nobody can read, to sign in with", "native", resolve, "front", 500);
    compare.note("a key nobody can read", (await events(bench)) === before ? null : "is changed");
  });
  await each("nothing broken", 200, isOld);
  await signs(bench, "a key that was damaged", 200, (side) => secretOf(one[side]));
}

export async function heldUp(bench: Bench) {
  const start = post(bench, "", { attempt: attemptOf("held"), body: { userId: own, name: "Held" } });
  const one = await both(bench, "a key before the wait", 200, start, isNew);
  const path = `/${idOf(one.native)}`;
  await bench.sync();
  const row = (client: PgPoolClient) =>
    client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [
      `identity.api-key-${idOf(one.native)}`,
    ]);
  const table = (client: PgPoolClient) => client.query("LOCK TABLE identity_api_key_secrets IN ACCESS EXCLUSIVE MODE");
  const attempt = attemptOf("long");
  const anew = post(bench, `${path}/rotate`, { attempt });
  const query = `action=rotate-api-key&target=${idOf(one.native)}`;
  const overtaken = conflict("owner-version-conflict");
  await blocking(bench, row, () => same(bench, "a key that is held for long", 409, anew, overtaken));
  await align(bench);
  await blocking(bench, table, () => same(bench, "a key while what is kept is held", 503, anew, unknown));
  await align(bench);
  await same(bench, "what came of a key that was held", 200, look(bench, attempt, query), nothing);
  await signs(bench, "the key as it was", 200, (side) => secretOf(one[side]));
  await blocking(bench, table, async (release) => {
    const asked = both(bench, "a key while what is kept is held for a moment", 200, anew, isNew);
    await waiting(bench);
    await release();
    await kept(bench, "a key while what is kept is held for a moment", await asked);
  });
}

const keeping: Caught = {
  table: "identity_api_key_secrets",
  on: "BEFORE INSERT ON identity_api_key_secrets",
  when: "TRUE",
};

/** What is kept of each key is what its stream says last. */
async function whole({ compare, databases }: Bench, name: string) {
  for (const side of sides) {
    const { rows } = await databases.on(side, "identity").query<{ count: number }>(
      `SELECT count(*)::int AS count FROM identity_api_key_secrets kept WHERE secret_hash IS DISTINCT FROM (
        SELECT payload->>'secretHash' FROM event_store_events
          WHERE stream_id = 'identity.api-key-' || kept.api_key_id AND event_type = '${proved}'
          ORDER BY stream_version DESC LIMIT 1)`,
    );
    compare.note(`${name}: what ${side} keeps`, rows[0]!.count === 0 ? null : `is of ${rows[0]!.count} other secrets`);
  }
}

/** An event, what is kept and the receipt are stored together or not at all. */
export async function died(bench: Bench) {
  const { compare, databases } = bench;
  for (const [word, write, isStored] of [
    ["k rcpt", inserted(receipt), false],
    ["k made", inserted(created), false],
    ["k kept", keeping, false],
    ["k done", committing(proved), true],
  ] as const) {
    const attempt = attemptOf(word);
    const ask = post(bench, "", { attempt, body: { userId: own, name: `Crash ${word}` } });
    await struck(bench, word, write, isStored, { key: attempt, ask, query: make });
    await whole(bench, `after ${word}`);
  }

  // Without a receipt as well.
  const native = databases.on("native", "identity");
  const before = await events(bench);
  const undo = await trap(native, true, keeping);
  const ask = post(bench, "", { body: { userId: own, name: "Not Kept" } });
  await compare.alone("a key that cannot be kept", "native", ask, "front", 500);
  await undo();
  const stored = (await events(bench)) - before;
  compare.note("a key that cannot be kept", stored === 0 ? null : `stored ${stored}`);
  await align(bench);
}

const crowded = 12;

/** Many at once, half of them at either host of the native side. */
export async function crowds(bench: Bench) {
  const { compare, databases } = bench;
  const native = databases.on("native", "identity");
  const told = (answers: readonly Answer[]) =>
    answers.filter(({ status }) => status === 200).flatMap((answer) => answer.json<Said>().secret ?? []);
  const provedBy = async (one: string) => (await rowOf(bench, "native", one))?.secret_hash;

  const once = post(bench, "", { attempt: attemptOf("crowd"), body: { userId: own, name: "Many" } });
  const answers = await atOnce(bench, "one key many times", [200, 409, 503], Array(crowded).fill(once) as Ask[]);
  const secrets = told(answers);
  compare.note("one key many times", secrets.length === 1 ? null : `told ${secrets.length} secrets`);
  const after = await compare.alone("one key, after all", "native", once, "front", 200);
  const one = idOf(after);
  const isKept = (await provedBy(one)) === hashed(secrets[0] ?? "");
  compare.note("one key, after all", secretOf(after) === "" && isKept ? null : "has another secret");
  const { rows } = await native.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM event_store_events WHERE stream_id = $1",
    [`identity.api-key-${one}`],
  );
  compare.note("one key, after all", rows[0]!.count === 2 ? null : `has ${rows[0]!.count} events`);

  await bench.sync();
  for (const isSafe of [true, false]) {
    const name = `many that make a key anew, ${isSafe ? "each with an attempt" : "without one"}`;
    const asks = Array.from({ length: crowded }, (_, n) =>
      post(bench, `/${one}/rotate`, isSafe ? { attempt: attemptOf(`anew${n}`) } : {}),
    );
    const anew = told(await atOnce(bench, name, [200, 409, 503], asks));
    compare.note(name, anew.length > 0 ? null : "nobody was first");
    const proof = await provedBy(one);
    compare.note(name, anew.filter((secret) => hashed(secret) === proof).length === 1 ? null : "keep none of them");
    for (const secret of [...secrets, ...anew]) {
      const resolve = post(bench, "/resolve", { body: { secret } });
      const status = hashed(secret) === proof ? 200 : 401;
      await compare.alone(`${name}, to sign in with`, "native", resolve, "front", status);
    }
    await whole(bench, name);
  }
}
