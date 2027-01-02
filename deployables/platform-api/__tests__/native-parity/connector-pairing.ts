import { createHash, randomBytes } from "node:crypto";
import type { Bench } from "./bench";
import { id, type CallerName } from "./callers";
import { connect, stream } from "./channels-manual";
import { named, type Row } from "./channels-words";
import { align, context, everywhere } from "./channels-writes";
import type { Answer, Answers, Ask, AskOf, Door } from "./compare";
import { sides, type Side } from "./databases";
import { ago, hour } from "./times";

export const oauth = "/channel-connector/oauth";
/** Where the seller's extension and the operators' are sent back to. */
export const homes = [
  "https://ebnhngdhefamkdjajldafonajgkadfhh.chromiumapp.org/ucp/oauth/callback",
  "https://ghemdloifdkoadnapmigabiekchlholm.chromiumapp.org/ucp/oauth/callback",
] as const;
const scope = "channel-connector:claim channel-connector:report channel-connector:ingest";
export const wish = { redirect_uri: homes[0], scope, token_endpoint_auth_method: "none" } as const;

/** What only one side made. None of it may be logged. */
export const minted: string[] = [];
const verifier = randomBytes(32).toString("base64url");
minted.push(verifier);
const challenge = createHash("sha256").update(verifier).digest("base64url");
export const hashed = (text: string) => createHash("sha256").update(text).digest("hex");

export type Both = Readonly<Record<Side, string>>;
const each = <Told>(tell: (side: Side) => Told) =>
  Object.fromEntries(sides.map((side) => [side, tell(side)])) as Readonly<Record<Side, Told>>;
/** What each side made by itself is the same thing on both. */
function twin({ compare }: Bench, both: Both): Both {
  compare.twins.pair(hashed(both.typescript), hashed(both.native));
  minted.push(both.typescript, both.native);
  return both;
}

const secret = /\bcc_(at|rt|code)_[0-9a-f]{36}\b/gu;
/** An answer, but for the secrets in it. */
export const told = ({ text }: Answer) =>
  text.replace(secret, "cc_$1").replace(/"code":"[\w-]{43}"/u, '"code":"of the seller"');
export const place = (to: string) => to.replace(secret, "cc_$1");

/** Both sides refuse it with this word. */
export async function refuses(
  bench: Bench,
  name: string,
  status: number,
  word: string,
  ask: AskOf,
  door?: Door,
  relayed?: true,
) {
  const { native } = await bench.compare.same(`${name}, ${door ?? "front"}`, status, ask, { door, relayed });
  bench.compare.note(name, native.text === JSON.stringify({ error: word }) ? null : `says ${native.text}, not ${word}`);
}

export const post = (path: string, body: unknown = {}): Ask => ({ method: "POST", path: `${oauth}${path}`, body });
export const of = (connection: number | string, more = "") =>
  `/connections/${typeof connection === "number" ? named(connection) : connection}/connector-pairing${more}`;

let connections = 7_000;
/** A connection of its own, whose first event these followed. */
export async function connected(bench: Bench, then: readonly string[] = ["activated"]) {
  connections += 1;
  await connect(bench, connections, then);
  await align(bench);
  return connections;
}

export async function registered({ compare }: Bench, door: Door = "front", more: Row = {}): Promise<Both> {
  const ask = post("/register", { ...wish, ...more });
  const answers = await compare.same("an extension that says where it is", 200, ask, { door });
  return each((side) => answers[side].json<{ client_id: string }>().client_id);
}

/** The seller asks for a code. */
export async function coded(
  bench: Bench,
  connection: number,
  door: Door = "front",
  { body = {}, caller = "owner" }: Readonly<{ body?: unknown; caller?: CallerName }> = {},
): Promise<Readonly<{ code: Both; pairing: Both }>> {
  const ask = bench.at(of(connection, "/code"), caller, { method: "POST", body });
  const answers = await bench.compare.same(`a code for connection ${connection}`, 200, ask, { door, told });
  const said = each((side) => answers[side].json<{ code: string; pairingId: string }>());
  const code = twin(
    bench,
    each((side) => said[side].code),
  );
  return { code, pairing: each((side) => said[side].pairingId) };
}

export type Query = Readonly<Record<string, string>>;
export const query = (client: string, more: Query = {}) => ({
  response_type: "code",
  client_id: client,
  redirect_uri: homes[0] as string,
  code_challenge: challenge,
  code_challenge_method: "S256",
  state: "a+b&c=d%20\u00e9/~'",
  ...more,
});
/** The browser comes from the extension. */
export const asks =
  ({ fixture }: Bench, client: Both, caller: CallerName = "owner", more: Query = {}) =>
  (side: Side): Ask => ({
    path: `${oauth}/authorize?${new URLSearchParams(query(client[side], more))}`,
    headers: fixture.callers[caller].headers,
  });
export const saidBack = ({ headers }: Answer, name: string) =>
  new URL(headers.location ?? "https://nowhere.example").searchParams.get(name);
export async function authorized(bench: Bench, client: Both, door: Door = "front"): Promise<Both> {
  const answers = await bench.compare.same("a browser that is let in", 302, asks(bench, client), { door, place });
  const code = each((side) => saidBack(answers[side], "code") ?? "");
  bench.compare.note(
    "a browser that is let in",
    code.typescript && code.native ? null : answers.native.headers.location!,
  );
  return twin(bench, code);
}

type AskOfSide = (side: Side) => Ask;
export const byCode =
  (client: Both, code: Both, more: Row = {}): AskOfSide =>
  (side) =>
    post("/token", {
      grant_type: "authorization_code",
      client_id: client[side],
      redirect_uri: homes[0],
      code: code[side],
      code_verifier: verifier,
      ...more,
    });
export const byRefresh =
  (client: Both, token: Both): AskOfSide =>
  (side) =>
    post("/token", { grant_type: "refresh_token", client_id: client[side], refresh_token: token[side] });
export async function given(bench: Bench, exchange: AskOfSide, door: Door = "front") {
  const answers = await bench.compare.same("new tokens", 200, exchange, { door, told });
  const said = (name: "access_token" | "refresh_token") =>
    twin(
      bench,
      each((side) => answers[side].json<Record<typeof name, string>>()[name]),
    );
  return { access: said("access_token"), refresh: said("refresh_token") };
}
export const revoking =
  (token: Both): AskOfSide =>
  (side) =>
    post("/revoke", { token: token[side] });
export const unpairing =
  ({ at }: Bench, connection: number, pairing: Both, revision: number): AskOfSide =>
  (side) =>
    at(of(connection, "/unpair"), "owner", { method: "POST", body: { pairingId: pairing[side], revision } });

export type Pairing = Readonly<{ state: string; grantorActive: boolean | null }>;
/** Both tell the same of a pairing, and that it is this. */
export async function shows(bench: Bench, connection: number, state: string, door: Door = "front"): Promise<Answers> {
  const name = `connection ${connection} is ${state}, ${door}`;
  const answers = await bench.compare.same(name, 200, bench.at(of(connection), "owner"), { door });
  const said = answers.native.json<Pairing>().state;
  bench.compare.note(name, said === state ? null : `says ${said}`);
  return answers;
}

/** An extension that is let in, all of it at one host. No other code of the seller waits then. */
export async function paired(bench: Bench, door: Door = "front") {
  await forgotten(bench);
  const connection = await connected(bench);
  const client = await registered(bench, door);
  const { pairing } = await coded(bench, connection, door);
  const tokens = await given(bench, byCode(client, await authorized(bench, client, door)), door);
  return { connection, client, pairing, ...tokens };
}

const kept = [
  [context, "channel_connector_pairings", "created_sequence"],
  [context, "channel_connector_liveness_authority", "connection_id"],
  // Two requests may be noted in one millisecond, and a note is never changed.
  [context, "channel_connector_audit", "occurred_at, ctid"],
  [context, "event_store_events", "global_position"],
  ["auth", "auth_connector_clients", "created_at, ctid"],
  ["auth", "auth_connector_grants", "created_at"],
] as const;
/**
 * What both sides have stored of all this. The category of a stream is the part of its name before the last dash, and
 * holds a piece of an id that is another on each side. So only whether it is that part is compared.
 */
export async function alike({ compare, databases }: Bench, when: string) {
  // What was made for a request that failed after it was told to nobody, so its hash has had no twin yet.
  const hashes = await Promise.all(
    sides.map(async (side) => {
      const sql = `SELECT hash FROM auth_connector_grants,
          LATERAL unnest(ARRAY[code_hash, access_hash, refresh_hash]) WITH ORDINALITY one (hash, n) ORDER BY created_at, n`;
      const { rows } = await databases.on(side, "auth").query<{ hash: string | null }>(sql);
      return rows.map(({ hash }) => hash);
    }),
  );
  for (const [n, hash] of hashes[0]!.entries()) {
    const other = hashes[1]![n];
    if (hash && other) compare.twins.pair(hash, other);
  }
  for (const [name, table, key] of kept)
    await compare.rows(
      `${table}, ${when}`,
      (side: Side) => databases.on(side, name),
      table === "event_store_events"
        ? `SELECT (to_jsonb(row) || jsonb_build_object('stream_category',
            stream_category = regexp_replace(stream_id, '-[^-]*$', '')))::text AS row FROM ${table} row ORDER BY ${key}`
        : `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${key}`,
    );
}

/** While a table is not there. */
export async function away(
  { databases }: Bench,
  name: typeof context | "auth" | "inventory",
  table: string,
  during: () => Promise<void>,
) {
  const rename = async (from: string, to: string) => {
    for (const side of sides) await databases.on(side, name).query(`ALTER TABLE ${from} RENAME TO ${to}`);
  };
  await rename(table, `${table}_away`);
  await during();
  await rename(`${table}_away`, table);
}

/**
 * For a refresh token both ask Channels before Auth replaces it. For a code the TypeScript API asks after Auth, so where
 * Channels refused, the native host alone has not used the code up. Once that is seen, both have the same again.
 */
export async function spared({ compare, databases }: Bench, name: string, connection: number, door: Door) {
  if (door !== "front") return;
  const columns = ["revision", "code_hash", "access_hash", "access_expires_at", "refresh_hash", "expires_at"] as const;
  const [typescript, native] = await Promise.all(
    (["typescript", "native"] as const).map(async (side) => {
      const sql = `SELECT grant_id, ${columns.map((column) => `${column}::text`).join(", ")} FROM auth_connector_grants
        WHERE connection_id = $1 ORDER BY created_at DESC LIMIT 1`;
      const { rows } = await databases.on(side, "auth").query<Record<string, string | null>>(sql, [named(connection)]);
      return rows[0]!;
    }),
  );
  const [theirs, ours] = [Number(typescript!.revision), Number(native!.revision)];
  compare.note(name, theirs === ours + 1 ? null : `left revision ${theirs} and ${ours} of the grant`);
  const set = columns.map((column, n) => {
    const type = column === "revision" ? "int" : column.endsWith("_at") ? "timestamptz" : "text";
    return `${column} = $${n + 2}::${type}`;
  });
  await databases
    .on("native", "auth")
    .query(`UPDATE auth_connector_grants SET ${set.join(", ")} WHERE grant_id = $1`, [
      native!.grant_id,
      ...columns.map((column) => typescript![column] ?? null),
    ]);
}

/** SQL on what Auth keeps, on both sides. */
export const inAuth = async ({ databases }: Bench, sql: string, ...values: unknown[]) => {
  for (const side of sides) await databases.on(side, "auth").query(sql, values);
};
/** Changes what Auth keeps of a connection's grants. */
export const granted = (bench: Bench, connection: number, set: string) =>
  inAuth(bench, `UPDATE auth_connector_grants SET ${set} WHERE connection_id = $1`, named(connection));
/** Changes what Channels keeps of a connection's pairings. */
export const changed = (bench: Bench, connection: number, set: string) =>
  everywhere(bench, `UPDATE channel_connector_pairings SET ${set} WHERE connection_id = $1`, [named(connection)]);
export const past = `'${ago(hour)}'::timestamptz`;
/** Somebody leaves the account, or is back. */
export const belongs = (bench: Bench, user: number, status: "revoked" | "active") =>
  inAuth(bench, "UPDATE auth_identity_user_memberships SET status = $2 WHERE user_id = $1", id("usr", user), status);
/** Nobody has a code left that waits for a browser. */
export const forgotten = (bench: Bench) =>
  everywhere(
    bench,
    `UPDATE channel_connector_pairings SET state = 'closed', code_hash = NULL, revision = revision + 1, closed_at = created_at
      WHERE state = 'code'`,
  );

/**
 * What several requests at once left in the audit has no order of its own, so it gets one: a microsecond
 * between each two that the connection brought.
 */
export const ordered = (bench: Bench, connection: number) =>
  everywhere(
    bench,
    `UPDATE channel_connector_audit SET occurred_at = first + n * interval '1 microsecond'
      FROM (SELECT request_id AS one, min(occurred_at) OVER () AS first,
          row_number() OVER (ORDER BY outcome, reason, pairing_id) AS n
        FROM channel_connector_audit WHERE connection_id = $1 AND route = 'ingest') brought WHERE request_id = one`,
    [named(connection)],
  );

let wentOn = 0;
/** The connection goes on as this kind of event says. */
export async function goesOn(bench: Bench, connection: number, kind: "paused" | "resumed" | "disconnected") {
  const event = `${id("evt", connection)}_${++wentOn}`;
  for (const side of sides)
    await bench.databases.on(side, context).query(
      `WITH next AS (
          UPDATE event_store_streams SET current_version = current_version + 1 WHERE stream_id = $1 RETURNING current_version)
        INSERT INTO event_store_events SELECT (jsonb_populate_record(last, jsonb_build_object(
          'event_id', $2::text, 'event_type', $3::text, 'stream_version', next.current_version,
          'global_position', nextval('event_store_events_global_position_seq'),
          'payload', jsonb_build_object('connectionId', $4::text)))).*
        FROM event_store_events last, next WHERE stream_id = $1 AND stream_version = next.current_version - 1`,
      [stream(connection), event, `channels.connection.${kind}`, named(connection)],
    );
  await align(bench);
}
