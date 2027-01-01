import { createHash, randomBytes } from "node:crypto";
import type { JsonObject } from "@chase-sets/primitives/json";
import type { PlatformApiContextName } from "../../src/config";
import { person } from "./auth-codes";
import { noted } from "./auth-fixtures";
import { committing, elsewhere, keeping, post, refused } from "./auth-signing-in";
import { atOnce, type Bench } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import { strike, trap, type Caught } from "./collections-failures";
import type { Ask, Door } from "./compare";
import { sides, type Side } from "./databases";
import * as fresh from "./freshness";
import { tell } from "./identity-fixtures";
import { ago, day, minute } from "./times";

const look = "/invitations/inspect";
const link = "/invitations/acceptance-link/request";
const doors = ["front", "back"] as const satisfies readonly Door[];
const failed = `"error"`;
const gone = "Invitation is unavailable.";
const early = `"code":"projection_freshness_timeout"`;
const unproven = "Invitation acceptance token is invalid or expired.";
const disposable = `"code":"disposable_email_domain"`;
const full = {
  invitation: `"surface":"auth.invitation.acceptance-link.identifier"`,
  place: `"surface":"auth.invitation.acceptance-link.ip"`,
} as const;
/** The same time as an event tells it, which knows no microseconds. */
const inEvents = (milliseconds: number) => ago(milliseconds).replace("456Z", "Z");
const digest = (secret: string) => createHash("sha256").update(secret).digest("hex");
/** Of those many ask for at once: how often each is asked for is up to chance. */
const raced: string[] = [];

type Said = readonly [type: string, payload: JsonObject];
type How = Readonly<{
  /** Of Auth's row, or that there is none. */
  row?: Readonly<Record<string, unknown>> | "none";
  /** Of how Identity began it, or that it did not. */
  begun?: JsonObject | "never";
  /** What became of it there. */
  then?: readonly Said[];
}>;
export type Invitation = Readonly<{ invitationId: string; token: string }>;

let invitations = 300;
/** An invitation both contexts know of, and what lets its owner accept it. */
export async function invite({ databases }: Bench, { row, begun, then = [] }: How = {}): Promise<Invitation> {
  const n = (invitations += 1);
  const invitationId = id("ivt", n);
  const token = `invite_${randomBytes(18).toString("hex")}`;
  const email = `asked-to-join-${n}@example.test`;
  const until = ago(-day);
  for (const side of sides) {
    if (row !== "none")
      await insert(databases.on(side, "auth"), "auth_identity_invitations", {
        invitation_id: invitationId,
        account_id: accounts.owner,
        email,
        role_key: "viewer",
        status: "pending",
        expires_at: until,
        invited_by_user_id: id("usr", 1),
        ...row,
      });
    if (begun !== "never")
      await tell(databases.on(side, "identity"), "invitation", invitationId, [
        [
          "created",
          { invitationId, accountId: accounts.owner, email, roleKey: "viewer", expiresAt: inEvents(-day), ...begun },
        ],
        ["acceptance-token-issued", { tokenHash: digest(token), expiresAt: inEvents(-day) }],
        ...then,
      ]);
  }
  return { invitationId, token };
}

export const looking = (bench: Bench, body: unknown, by?: CallerName) => post(bench, look, body, by);
const asking = (
  bench: Bench,
  { invitationId }: Pick<Invitation, "invitationId">,
  more: object = {},
  at = elsewhere(),
) => post(bench, link, { invitationId, ...more }, "nobody", at);

/** Both say that it is so. */
async function is(bench: Bench, name: string, status: string, body: unknown, door: Door = "front") {
  const { native } = await bench.compare.same(name, 200, looking(bench, body), { door });
  const said = native.json<{ status: string }>().status;
  bench.compare.note(name, said === status ? null : `is ${said}`);
}

/** What makes no invitation, to either route. */
const unread = [
  ["no JSON", "{"],
  ["an empty body", ""],
  ["null", "null"],
] as const;

const never: Said = ["resent", { expiresAt: inEvents(minute) }];
const by: Said = ["accepted", { userId: id("usr", 1), acceptedAt: "2026-12-20T00:00:00.000Z" }];

/** What somebody is told of an invitation before they accept it. */
export async function lookingAtOne(bench: Bench) {
  const { compare, fixture } = bench;
  const plain = await invite(bench);
  for (const door of doors) await is(bench, `one that waits, ${door}`, "pending", plain, door);
  for (const name of Object.keys(fixture.callers) as CallerName[])
    await compare.same(`one that waits, by ${name}`, 200, looking(bench, plain, name));
  for (const [name, row] of [
    ["to another role", { role_key: "account-admin" }],
    ["to a role with odd dashes", { role_key: "-a--b1-\u00e9t-C" }],
    ["to an account Auth has no row of", { account_id: id("acc", 7_777) }],
    ["by somebody Auth has no row of", { invited_by_user_id: id("usr", 7_777) }],
    ["by nobody who is named", { invited_by_user_id: null }],
    ["by somebody suspended", { invited_by_user_id: id("usr", 20) }],
    ["with a state nobody knows", { status: "revoked" }],
  ] as const)
    await is(bench, name, "pending", await invite(bench, { row }));

  // Whoever has no sign-in yet is shown first what they agree to.
  const there = await person(bench, { address: true });
  for (const [n, email] of [there.email, `  ${there.email.toUpperCase()} `, `x${there.email}`].entries())
    for (const door of doors) {
      const name = `to somebody, ${n}, ${door}`;
      const one = await invite(bench, { row: { email } });
      const { native } = await compare.same(name, 200, looking(bench, one), { door });
      const { registers } = native.json<{ registers: unknown }>();
      compare.note(name, registers === (n === 2) ? null : `says ${String(registers)}`);
    }

  for (const [name, status, row] of [
    ["accepted", "accepted", { status: "accepted" }],
    ["accepted, and over", "accepted", { status: "accepted", expires_at: ago(day) }],
    ["cancelled", "revoked", { status: "cancelled" }],
    ["declined", "revoked", { status: "declined" }],
    ["expired", "expired", { status: "expired" }],
    ["over", "expired", { expires_at: ago(minute) }],
    ["over since ever", "expired", { expires_at: "-infinity" }],
    ["without an end", "expired", { expires_at: "infinity" }],
  ] as const) {
    const one = await invite(bench, { row });
    for (const [how, body] of [
      ["", one],
      [", without a token", { invitationId: one.invitationId }],
    ] as const)
      await is(bench, `${name}${how}`, status, body);
  }

  const { invitationId, token } = plain;
  for (const [name, body] of [
    ["without a token", { invitationId }],
    ["with an empty token", { invitationId, token: "" }],
    ["with another token", { invitationId, token: `${token}0` }],
    ["with a token in capitals", { invitationId, token: token.toUpperCase() }],
    ["with its hash", { invitationId, token: digest(token) }],
    ["with a number", { invitationId, token: 7 }],
    ["with space around", { invitationId: ` ${invitationId} `, token }],
    ["one nobody has", { invitationId: id("ivt", 9_999), token }],
    ["none", { token }],
    ["a list", []],
    ["a text", '"x"'],
    ["a number", "7"],
  ] as const)
    await is(bench, name, "unavailable", body);
  await is(bench, "with lists of one", "pending", { invitationId: [invitationId], token: [token] });
  // Identity is asked last, and whatever is wrong there lets nobody in.
  for (const [name, how] of [
    ["Identity does not know", { begun: "never" }],
    ["accepted already", { then: [by] }],
    ["cancelled already", { then: [["cancelled", {}]] }],
    ["declined already", { then: [["declined", {}]] }],
    ["expired already", { then: [["expired", {}]] }],
    [
      "with another link since",
      { then: [["acceptance-token-issued", { tokenHash: digest("x"), expiresAt: inEvents(-day) }]] },
    ],
    [
      "with a link that is over",
      { then: [["acceptance-token-issued", { tokenHash: "x", expiresAt: inEvents(minute) }]] },
    ],
    ["over for Identity", { then: [never] }],
  ] as const satisfies readonly (readonly [string, How])[]) {
    const one = await invite(bench, how);
    for (const door of doors) await is(bench, `${name}, ${door}`, "unavailable", one, door);
  }
  const renamed = await invite(bench, { then: [["renamed", {}]] });
  await compare.same("one that became something nobody knows", 200, looking(bench, renamed));

  for (const [name, body] of unread) await refused(bench, name, 500, failed, looking(bench, body));
  await refused(bench, "one no table holds", 500, failed, looking(bench, { invitationId: "a\u0000b", token }));
}

const intent = "projection_name = 'auth-invitation-acceptance-link-notification-intent'";
const issuing = "identity.invitation.acceptance-token-issued";

/** What was sent for an invitation, one after the other, on one side. */
export async function sent({ databases }: Bench, side: Side, { invitationId }: Pick<Invitation, "invitationId">) {
  const { rows } = await databases.on(side, "auth").query<{ link: string }>(
    `SELECT message_json::jsonb->'templateData'->>'invitationLink' AS link FROM notification_outbox
      WHERE ${intent} AND message_json::text LIKE '%' || $1 || '%' ORDER BY outbox_id`,
    [invitationId],
  );
  return rows.map(({ link }) => new URL(link).searchParams.get("token") ?? "");
}

type Count = readonly [events: number, emails: number];
/** So many links were stored by Identity, and so many of them sent. */
async function counts(bench: Bench, name: string, one: Pick<Invitation, "invitationId">, wanted: Count) {
  const { compare, databases } = bench;
  const { rows } = await databases.on("native", "identity").query<{
    count: string;
  }>("SELECT count(*) FROM event_store_events WHERE stream_id = $1 AND event_type = $2", [`identity.invitation-${one.invitationId}`, issuing]);
  const found: Count = [Number(rows[0]!.count), (await sent(bench, "native", one)).length];
  compare.note(name, String(found) === String(wanted) ? null : `is ${String(found)}, not ${String(wanted)}`);
}

/** The last link lets its owner accept, at either host, and none before it does. */
async function lastOneCounts(bench: Bench, name: string, one: Pick<Invitation, "invitationId">) {
  const tokens: Readonly<Record<Side, readonly string[]>> = {
    native: await sent(bench, "native", one),
    typescript: await sent(bench, "typescript", one),
  };
  for (const [n] of tokens.native.entries()) {
    const status = n === tokens.native.length - 1 ? "pending" : "unavailable";
    const ask = (side: Side): Ask => looking(bench, { ...one, token: tokens[side][n] ?? "" });
    for (const door of doors) {
      const title = `${name}, link ${n}, ${door}`;
      const { native } = await bench.compare.same(title, 200, ask, { door });
      bench.compare.note(
        title,
        native.text.includes(`"status":"${status}"`) ? null : `is ${native.text.slice(0, 200)}`,
      );
    }
  }
}

/** Whoever invites somebody, or was invited, has the link sent, which is in the email alone. */
export async function askingForOne(bench: Bench) {
  const { compare } = bench;
  const plain = await invite(bench);
  await compare.same("a link", 200, asking(bench, plain));
  await is(bench, "the one from before", "unavailable", plain);
  await compare.same("another one, behind", 200, asking(bench, plain), { door: "back" });
  await compare.same("and another one", 200, asking(bench, plain));
  await counts(bench, "three links", plain, [4, 3]);
  await lastOneCounts(bench, "three links", plain);

  for (const [name, how] of [
    ["to another role", { row: { role_key: "account-admin" } }],
    ["to an account Auth has no row of", { row: { account_id: id("acc", 7_777) } }],
    ["to an address Identity has otherwise", { begun: { email: "asked-otherwise@example.test" } }],
    ["to one that is over soon", { row: { expires_at: ago(-5 * minute) } }],
    [
      "that another link was over for",
      { then: [["acceptance-token-issued", { tokenHash: "x", expiresAt: inEvents(day) }]] },
    ],
  ] as const satisfies readonly (readonly [string, How])[]) {
    const one = await invite(bench, how);
    await compare.same(name, 200, asking(bench, one));
    await lastOneCounts(bench, name, one);
  }
  for (const [name, landingPath] of [
    ["to a page of the site", "/join?x=1&token=old&y=%20z&token=older#here"],
    ["to a page with space around", " /join\u00a0"],
    ["to a page elsewhere", "//elsewhere.example.test"],
    ["to a page of another site", "https://elsewhere.example.test/x"],
    ["to a page that is none", 7],
    ["to a page with a backslash", "/\\elsewhere.example.test"],
    ["to a page in other letters", "/\u00e9 \u4e00?q=\"'&z=*~!()"],
  ] as const)
    await compare.same(name, 200, asking(bench, await invite(bench), { landingPath }));
  const proxied = { "x-forwarded-host": "Shop.example.test, api.test", "x-forwarded-proto": "https" };
  await compare.same(
    "behind a proxy nobody trusts",
    200,
    asking(bench, await invite(bench), {}, { ...proxied, ...elsewhere() }),
    { door: "back" },
  );
  for (const by of ["owner", "agent", "checkout guest"] as const)
    await compare.same(`by the ${by}`, 200, post(bench, link, await invite(bench), by));

  for (const [name, status, words, how] of [
    ["one that was accepted", 404, gone, { row: { status: "accepted" } }],
    ["one that was cancelled", 404, gone, { row: { status: "cancelled" } }],
    ["one that is over", 404, gone, { row: { expires_at: ago(minute) } }],
    ["one without an end", 404, gone, { row: { expires_at: "infinity" } }],
    ["one Auth does not know", 404, gone, { row: "none" }],
    ["one Identity does not know", 404, gone, { begun: "never" }],
    ["one that was accepted already", 404, gone, { then: [by] }],
    ["one that was cancelled already", 404, gone, { then: [["cancelled", {}]] }],
    ["one that is over for Identity", 404, gone, { then: [never] }],
    ["one that is over sooner there", 403, unproven, { begun: { expiresAt: inEvents(-5 * minute) } }],
  ] as const satisfies readonly (readonly [string, number, string, How])[]) {
    const one = await invite(bench, how);
    for (const door of doors) await refused(bench, `${name}, ${door}`, status, words, asking(bench, one), door);
    await counts(bench, name, one, ["begun" in how && how.begun === "never" ? 0 : 1, 0]);
  }
  for (const [name, body] of [
    ["none", {}],
    ["a list", []],
    ["a text", '"x"'],
  ] as const)
    await refused(bench, name, 404, gone, post(bench, link, body));
  for (const [name, body] of unread) await refused(bench, name, 500, failed, post(bench, link, body));
  await refused(bench, "one no table holds", 500, failed, asking(bench, { invitationId: "a\u0000b" }));
}

/** Identity asks for the link right after it stored the invitation, and names it. */
export async function behindIdentity(bench: Bench) {
  const { compare } = bench;
  const naming = (one: Pick<Invitation, "invitationId">, source: string, position: number): Ask => {
    const { headers } = fresh.after(bench, link, { [source]: position }, "nobody");
    return asking(bench, one, {}, { ...headers, ...elsewhere() });
  };
  const applied = (position: number) =>
    fresh.applied(bench, "auth", "identity", position, [["auth-identity-invitation-projection", 1]]);
  await applied(noted);
  const unknown = await invite(bench, { row: "none" });
  await refused(bench, "one that is not there yet", 503, early, naming(unknown, "identity", noted + 1));
  await refused(bench, "one that is not there", 404, gone, naming(unknown, "identity", noted));
  await refused(bench, "behind something else", 404, gone, naming(unknown, "catalog", 99));
  const over = await invite(bench, { row: { status: "expired" } });
  await refused(bench, "one that is over so far", 503, early, naming(over, "identity", noted + 1));
  await compare.same("one that is there", 200, naming(await invite(bench), "identity", noted + 1));
  await refused(bench, "a receipt nobody can read", 404, gone, {
    ...asking(bench, over, {}, { "chase-sets-read-after-write": "x", ...elsewhere() }),
  });
  await applied(noted + 1);
  await refused(bench, "one that is over, later", 404, gone, naming(over, "identity", noted + 1));
}

/** Three an hour are the last for an invitation, and ten for a place, which is counted first. */
export async function askingForMany(bench: Bench) {
  const { compare } = bench;
  const one = await invite(bench);
  for (let n = 0; n < 3; n += 1)
    await compare.same(`link ${n} of three`, 200, asking(bench, one), { door: doors[n % 2]! });
  for (const door of doors) await refused(bench, `one more, ${door}`, 429, full.invitation, asking(bench, one), door);
  const near = { "x-forwarded-for": "2001:db8:52::1, 10.0.0.1" };
  for (let n = 0; n < 10; n += 1)
    await refused(bench, `${n} of a place`, 404, gone, asking(bench, { invitationId: id("ivt", 9_000 + n) }, {}, near));
  const other = await invite(bench);
  for (let n = 0; n < 4; n += 1)
    await refused(bench, `one more of a place, ${n}`, 429, full.place, asking(bench, other, {}, near));
  await refused(bench, "both are full", 429, full.place, asking(bench, one, {}, near));
  // What the place was refused was not counted for the invitation.
  for (let n = 0; n < 3; n += 1) await compare.same(`elsewhere, ${n}`, 200, asking(bench, other));
  await refused(bench, "elsewhere, one more", 429, full.invitation, asking(bench, other));

  await bench.admit({ mode: "invitation", disposableEmailMode: "enforce" });
  const row = { email: "asked-for-a-while@yopmail.com" };
  const forAWhile = await invite(bench, { row });
  await refused(bench, "to an address for a while", 403, disposable, asking(bench, forAWhile));
  await counts(bench, "to an address for a while", forAWhile, [1, 0]);
  await bench.admit();
  await compare.same("to an address for a while, let by", 200, asking(bench, forAWhile));
}

const issued: Caught = {
  table: "event_store_events",
  on: "BEFORE INSERT ON event_store_events",
  when: `NEW.event_type = '${issuing}'`,
};
const mail = keeping("notification_outbox");

/** The host dies before Identity stored the link, before the email is kept, and after either. */
export async function lostLinks(bench: Bench) {
  const { compare, databases } = bench;
  // Where the native host dies, whether that is stored, and the write that fails to leave as much on the other side.
  for (const [name, context, dies, isStored, fails, left] of [
    ["before the link is stored", "identity", issued, false, issued, [1, 0]],
    ["once the link is stored", "identity", committing(issued), true, mail, [2, 0]],
    ["before the email is kept", "auth", mail, false, mail, [2, 0]],
    ["once the email is kept", "auth", committing(mail), true, null, [2, 1]],
  ] as const satisfies readonly (readonly [string, PlatformApiContextName, Caught, boolean, Caught | null, Count])[]) {
    const one = await invite(bench);
    const ask = asking(bench, one);
    const at = fails === issued ? "identity" : "auth";
    const undo = fails && (await trap(databases.on("typescript", at), true, fails));
    await compare.alone(`${name}, on the other side`, "typescript", ask, "front", fails ? 500 : 200);
    await undo?.();
    await strike(bench, context, name, ask, dies, isStored);
    await counts(bench, name, one, left);
    await compare.same(`${name}, again`, 200, asking(bench, one));
    await counts(bench, `${name}, again`, one, [left[0] + 1, left[1] + 1]);
    await lastOneCounts(bench, `${name}, again`, one);
  }
}

/** What both stored of all that, and that none of it is in what the native host tells others. */
export async function storedLinks({ compare, databases, hosts }: Bench) {
  const isRaced = (column: string) => raced.map((one) => ` AND ${column} NOT LIKE '%${one}%'`).join("");
  const emails = `SELECT regexp_replace(
        regexp_replace((to_jsonb(row) - 'outbox_id' - 'delivery_id')::text, 'invite_[0-9a-f]{36}', 'a token', 'g'),
        '(correlationId[^0-9a-f]+)' || correlation_id, '\\1its own'
      ) || ' ' || (message_json::text ~ 'invite_[0-9a-f]{36}') || ' ' ||
      (delivery_id LIKE '%' || source_event_id || '%') AS row
    FROM notification_outbox row WHERE ${intent}${isRaced("message_json::text")} ORDER BY outbox_id`;
  const all = await compare.rows("emails", (side) => databases.on(side, "auth"), emails);
  compare.note("emails", all > 20 ? null : "are too few");
  for (const side of sides) {
    const { rows } = await databases.on(side, "auth").query<{ row: string }>(emails);
    const odd = rows.filter(({ row }) => !row.endsWith("} true true"));
    compare.note("emails", odd.length === 0 ? null : `${odd.length} on ${side} do not fit what they were made of`);
  }
  // Identity is asked in a span of its own by the TypeScript, and in the request's by the native host.
  const events = `SELECT ((to_jsonb(row) - 'span_id' - 'parent_span_id') #- '{payload,tokenHash}')::text || ' ' ||
      (payload->>'tokenHash' ~ '^[0-9a-f]{64}$') AS row
    FROM event_store_events row
    WHERE event_type = '${issuing}' AND stream_version > 2${isRaced("stream_id")} ORDER BY global_position`;
  const links = await compare.rows("links", (side) => databases.on(side, "identity"), events);
  compare.note("links", links > 20 ? null : "are too few");
  for (const [name, text] of [
    ["the logs", hosts.logs()],
    ["what was exported", hosts.exported()],
  ] as const) {
    compare.note(name, /\binvite_[0-9a-f]/u.test(text) ? "hold what lets somebody accept" : null);
    for (const secret of ["asked-", "You're invited", "elsewhere", "/join", "/invite/"])
      compare.note(name, text.includes(secret) ? `hold ${secret}` : null);
  }
}

/** Many ask for one link at once, half of them at either host. */
export async function rushOfLinks(bench: Bench) {
  const { compare } = bench;
  const one = await invite(bench);
  raced.push(one.invitationId);
  const asked = Array.from({ length: 8 }, () => asking(bench, one));
  // One that was overtaken at Identity fails in either host, and nothing of it is stored.
  const answers = await atOnce(bench, "many links", [200, 429, 500], asked);
  const given = answers.filter(({ status }) => status === 200).length;
  compare.note("many links", given > 0 && given <= 3 ? null : `gives ${given}`);
  const counted = answers.filter(({ status }) => status !== 429).length;
  compare.note("many links", counted === 3 ? null : `counts ${counted}`);
  await counts(bench, "many links", one, [given + 1, given]);
  // Which of the emails holds the last link is up to who was second, and one of them does.
  const tokens = await sent(bench, "native", one);
  for (const door of doors) {
    const told = await Promise.all(
      tokens.map((token) => compare.alone("many links", "native", looking(bench, { ...one, token }), door, 200)),
    );
    const good = told.filter(({ text }) => text.includes(`"status":"pending"`)).length;
    compare.note("many links", good === 1 ? null : `${good} let somebody accept`);
  }
}
