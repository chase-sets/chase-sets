import { createHash, randomBytes } from "node:crypto";
import { representativePersonaIds } from "@chase-sets/catalog-seed/ids";

import { elsewhere, post, session } from "./auth-signing-in";
import { atOnce, type Bench } from "./bench";
import { id, insert } from "./callers";
import { strike, trap } from "./collections-failures";
import { readable, type Answer, type Ask, type Door } from "./compare";
import { sides, type Side } from "./databases";
import { publicHost } from "./hosts";
import { align } from "./identity-attempts";
import { tell } from "./identity-fixtures";
import { ago, day } from "./times";

const path = "/staging-persona-sign-in";
const host = "marketplace.staging.chasesets.com";
const site = `https://${host}`;
const admin = "https://admin.staging.chasesets.com";
/** What the drill sends, and what both hosts are told of it. Made for each run. */
const secret = `cs_stg_persona_${randomBytes(18).toString("hex")}`;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const then = "2026-12-01T00:00:00.000Z";

const aliases = ["card-vault", "sealed-stockroom"] as const;
type Alias = (typeof aliases)[number];
const email = (alias: Alias) => `drill-${alias}@example.test`;

type Headers = Readonly<Record<string, string | undefined>>;
/** As the drill asks, with what is changed about it. What is undefined is not sent. */
function asking(bench: Bench, body: unknown, more: Headers = {}): Ask {
  const headers: Headers = {
    ...elsewhere(),
    origin: site,
    host,
    authorization: `Bearer ${secret}`,
    ...more,
  };
  const said = Object.entries(headers).filter((one): one is [string, string] => one[1] !== undefined);
  return post(bench, path, body, "nobody", Object.fromEntries(said));
}

const link = /\bmagic_[0-9a-f]{36}\b/gu;
/** A link is another on each side, and is compared by what the table keeps of it. */
const aLink = {
  hashOf: ({ text }: Answer) => {
    const [token] = text.match(link) ?? [];
    return token ? digest(token) : null;
  },
  told: ({ text }: Answer) => readable(text.replaceAll(link, (token) => `magic ${digest(token)}`)),
};

/** The two people as staging's seed has them, each known to both contexts. */
async function seed({ databases }: Bench) {
  for (const [n, alias] of aliases.entries()) {
    const { userId, accountId } = representativePersonaIds[alias];
    const contact = { contactMethodId: id("ctm", 9_900 + n), type: "email", value: email(alias), verifiedAt: then };
    const profile = { displayName: `Drill ${n}`, givenName: "Drill", familyName: String(n) };
    for (const side of sides) {
      const auth = databases.on(side, "auth");
      await insert(auth, "auth_identity_accounts", {
        account_id: accountId,
        name: profile.displayName,
        display_name: profile.displayName,
        account_type: "personal",
        status: "active",
      });
      await insert(auth, "auth_identity_users", {
        user_id: userId,
        display_name: profile.displayName,
        given_name: profile.givenName,
        family_name: profile.familyName,
        primary_email: email(alias),
        status: "active",
        contact_methods: [contact],
        auth_methods: ["password", "magic-link"],
      });
      await insert(auth, "auth_identity_user_emails", {
        email: email(alias),
        user_id: userId,
        contact_method_id: contact.contactMethodId,
        is_verified: true,
      });
      await insert(auth, "auth_identity_user_memberships", {
        membership_id: id("mbr", 9_900 + n),
        user_id: userId,
        account_id: accountId,
        role_key: "owner",
        status: "active",
        updated_at: ago(day),
      });
      await tell(databases.on(side, "identity"), "user", userId, [
        ["created", { userId, ...profile, primaryEmail: email(alias), primaryContactMethod: contact }],
        ["auth-method-enabled", { authMethod: "magic-link" }],
      ]);
    }
  }
}

/** Runs it on both sides. */
const both = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, "auth").query(sql, [...values]);
};
/** Takes away the tries that were counted so far. */
const forget = (bench: Bench) =>
  both(bench, "DELETE FROM auth_attempt_counts WHERE limit_key LIKE 'auth.staging-persona-sign-in.%'");
const tries = async ({ databases }: Bench, side: Side) => {
  const sql = `SELECT coalesce(sum(attempts), 0)::int AS tries FROM auth_attempt_counts
    WHERE limit_key LIKE 'auth.staging-persona-sign-in.%'`;
  return (await databases.on(side, "auth").query<{ tries: number }>(sql)).rows[0]!.tries;
};
const links = async ({ databases }: Bench, side: Side) => {
  const sql = "SELECT count(*)::int AS links FROM identity_magic_link_tokens WHERE user_id = ANY($1)";
  const users = aliases.map((alias) => representativePersonaIds[alias].userId);
  return (await databases.on(side, "auth").query<{ links: number }>(sql, [users])).rows[0]!.links;
};

const vault = { alias: "card-vault" } as const;

/** Each refusal, in its order, and that none of them is counted or keeps a link. */
async function refusals(bench: Bench) {
  const { compare } = bench;
  const refused = async (name: string, status: number, why: string, ask: Ask, door: Door = "front") => {
    const { typescript, native } = await compare.same(name, status, ask, { door });
    const told = `{"error":"${why}"}`;
    for (const { text } of [typescript, native]) compare.note(name, text === told ? null : `says ${text.slice(0, 80)}`);
  };
  // Another site's page is refused by the native host itself, in words of its own, before the route is looked at.
  for (const [name, origin] of [
    ["from the admin site", admin],
    ["from nowhere", "null"],
    ["from the site in production", "https://marketplace.chasesets.com"],
    ["from the site without TLS", `http://${host}`],
    ["from a port of the site", `${site}:8443`],
  ] as const) {
    const ask = asking(bench, vault, { origin });
    await refused(name, 403, "origin-refused", ask, "back");
    const own = await compare.alone(name, "native", ask, "front", 403);
    compare.note(name, /origin-refused|"code":"forbidden"/u.test(own.text) ? null : "says otherwise");
  }
  await refused("without an origin", 403, "origin-refused", asking(bench, vault, { origin: undefined }));
  // What a proxy says it was called is not believed.
  const proxied = { host: publicHost, "x-forwarded-host": host, "x-forwarded-proto": "https" };
  await refused(
    "at another host behind a proxy",
    403,
    "origin-refused",
    asking(bench, vault, { ...proxied, origin: undefined }),
  );
  await refused("at another host, from the site", 403, "origin-refused", asking(bench, vault, proxied), "back");

  for (const [name, authorization] of [
    ["without a secret", undefined],
    ["with an empty secret", "Bearer "],
    ["with the secret alone", secret],
    ["with the secret in another scheme", `Basic ${secret}`],
    ["with the scheme in small letters", `bearer ${secret}`],
    ["with another secret", `Bearer ${secret.replace(/.$/u, (last) => (last === "0" ? "1" : "0"))}`],
    ["with the start of the secret", `Bearer ${secret.slice(0, -1)}`],
    ["with more than the secret", `Bearer ${secret}0`],
    ["with what is kept of the secret", `Bearer ${digest(secret)}`],
  ] as const)
    for (const [what, body] of [
      ["and a right body", vault],
      ["and no JSON", "{"],
    ] as const)
      await refused(`${name} ${what}`, 401, "secret-refused", asking(bench, body, { authorization }));

  for (const [name, body] of [
    ["no JSON", "{"],
    ["an empty body", ""],
    ["null", "null"],
    ["a list", "[]"],
    ["a text", '"card-vault"'],
    ["nobody named", {}],
    ["nobody they know", { alias: "owner" }],
    ["a name in other letters", { alias: "Card-Vault" }],
    ["a name with space around", { alias: " card-vault" }],
    ["a list of names", { alias: ["card-vault"] }],
    ["the id of one", { alias: representativePersonaIds["card-vault"].userId }],
    ["nobody, and nowhere", { alias: "owner", destination: "elsewhere" }],
  ] as const)
    await refused(name, 403, "alias-refused", asking(bench, body));
  for (const destination of [null, "", "public", "Admin", admin, ["admin"], 7, {}])
    await refused(
      `to ${JSON.stringify(destination)}`,
      403,
      "destination-refused",
      asking(bench, { ...vault, destination }),
    );

  // Somebody who cannot sign in with a link is told of no reason.
  const { userId, accountId } = representativePersonaIds["card-vault"];
  const user = "UPDATE auth_identity_users SET";
  const member = "UPDATE auth_identity_user_memberships SET";
  for (const [name, change, undo] of [
    ["suspended", `${user} status = 'suspended'`, `${user} status = 'active'`],
    [
      "without links",
      `${user} auth_methods = '["password", "magic_link", "Magic-Link"]'`,
      `${user} auth_methods = '["password", "magic-link"]'`,
    ],
    ["without any way", `${user} auth_methods = '[]'`, `${user} auth_methods = '["magic-link"]'`],
    ["a member no more", `${member} status = 'removed'`, `${member} status = 'active'`],
    [
      "a member of another account",
      `${member} account_id = 'acc_repr_other_account'`,
      `${member} account_id = '${accountId}'`,
    ],
    [
      "of an account that is closed",
      "UPDATE auth_identity_accounts SET status = 'closed' WHERE account_id LIKE 'acc_repr_%' AND $1 <> ''",
      "UPDATE auth_identity_accounts SET status = 'active' WHERE account_id LIKE 'acc_repr_%' AND $1 <> ''",
    ],
    ["whom nobody knows", `${user} user_id = 'usr_repr_nobody_user'`, null],
  ] as const) {
    const of = (sql: string) => (sql.includes("$1") ? sql : `${sql} WHERE user_id = $1`);
    await both(bench, of(change), [userId]);
    for (const door of ["front", "back"] as const)
      await refused(`somebody ${name}, ${door}`, 409, "not-ready", asking(bench, vault), door);
    if (undo) await both(bench, of(undo), [userId]);
    else await both(bench, `${user} user_id = $1 WHERE user_id = 'usr_repr_nobody_user'`, [userId]);
  }
  for (const side of sides) {
    compare.note("what was refused", (await tries(bench, side)) === 0 ? null : `is counted on ${side}`);
    compare.note("what was refused", (await links(bench, side)) === 0 ? null : `keeps a link on ${side}`);
  }
}

/** A link for each of them, to each site, that lets its owner in once. */
async function linksGiven(bench: Bench) {
  const { compare } = bench;
  for (const [alias, destination, door, page, used] of [
    ["card-vault", undefined, "front", `${site}/sign-in/magic`, "front"],
    ["card-vault", "marketplace", "back", `${site}/sign-in/magic`, "front"],
    ["card-vault", "admin", "front", `${admin}/access/sign-in/magic`, "back"],
    ["sealed-stockroom", "admin", "back", `${admin}/access/sign-in/magic`, "front"],
    ["sealed-stockroom", undefined, "front", `${site}/sign-in/magic`, "back"],
  ] as const) {
    const name = `a link for ${alias} to ${destination ?? "where it says nothing"}, ${door}`;
    const answers = await compare.same(name, 200, asking(bench, { alias, destination, more: "x" }), { door, ...aLink });
    if (sides.some((side) => answers[side].status !== 200)) continue;
    const given = (side: Side) => answers[side].json<{ link: string; expiresAt: string }>();
    const token = (side: Side) => new URL(given(side).link).searchParams.get("token")!;
    for (const side of sides) {
      const { link: to, expiresAt } = given(side);
      compare.note(name, to === `${page}?token=${token(side)}` ? null : `leads elsewhere on ${side}`);
      const left = Date.parse(expiresAt) - Date.now();
      compare.note(name, left > 590_000 && left <= 601_000 ? null : `lasts ${left} ms on ${side}`);
    }
    const from = elsewhere();
    const use = (side: Side) => post(bench, "/magic-link/consume", { token: token(side) }, "nobody", from);
    await session(bench, `${name}, used`, use, representativePersonaIds[alias].accountId, used);
    await compare.same(`${name}, used again`, 401, use, { door: used });
  }
}

/** Three for one of them in ten minutes, and ten from one place, together at both hosts of a side. */
async function tooMany(bench: Bench) {
  const { compare } = bench;
  const word = (surface: string) => `"surface":"auth.staging-persona-sign-in.${surface}"`;
  const full = async (name: string, surface: string, ask: Ask, door: Door = "front") => {
    const { native } = await compare.same(name, 429, ask, {
      door,
      told: ({ text }) => readable(text.replace(/(?<="retryAfterSeconds":)\d+/u, "0")),
    });
    compare.note(name, native.text.includes(word(surface)) ? null : `says ${native.text.slice(0, 200)}`);
    compare.note(name, native.headers["cache-control"] === "no-store" ? null : "may be kept");
  };
  await forget(bench);
  const place = { "x-forwarded-for": "2001:db8:d1::1, 10.0.0.1" };
  for (const [n, door] of (["front", "back", "front"] as const).entries())
    await compare.same(`the ${n} of three`, 200, asking(bench, vault, place), { door, ...aLink });
  for (const door of ["front", "back"] as const) await full(`one more, ${door}`, "alias", asking(bench, vault), door);
  for (let n = 3; n < 10; n += 1) await full(`the ${n} of a place`, "alias", asking(bench, vault, place));
  const other = { alias: "sealed-stockroom" } as const;
  await full("the eleventh of a place, for the other", "ip", asking(bench, other, place));
  await compare.same("the other elsewhere", 200, asking(bench, other), aLink);
}

/** Every column of a link but what lets somebody in, and that no text of it is kept for a worker to send. */
const rows = `SELECT (to_jsonb(row) - 'token_hash')::text || ' ' || (token_hash ~ '^[0-9a-f]{64}$') || ' ' ||
    (delivery_token IS NULL) AS row
  FROM identity_magic_link_tokens row WHERE email LIKE 'drill-%' ORDER BY created_at, token_id`;

/** The sign-in of the connector's drill, at hosts that are told they are staging's. */
export async function drill(bench: Bench) {
  const { compare, databases, hosts } = bench;
  const isolated = hosts.logs().length;
  await seed(bench);
  // The crowds before this one took another number of positions on either side.
  await align(bench, "auth");
  await bench.asStaging(digest(secret), [publicHost, host]);
  await refusals(bench);
  await linksGiven(bench);
  await tooMany(bench);

  // The host dies before the link is kept, and a statement that is refused gives none.
  await forget(bench);
  const keeps = {
    table: "identity_magic_link_tokens",
    on: "BEFORE INSERT ON identity_magic_link_tokens",
    when: "true",
  };
  const undo = await Promise.all(sides.map((side) => trap(databases.on(side, "auth"), true, keeps)));
  await compare.same("a link that cannot be kept", 500, asking(bench, vault));
  for (const one of undo) await one();
  await strike(bench, "auth", "a link that is lost", asking(bench, vault), keeps, false);
  await bench.asStaging(digest(secret), [publicHost, host]);

  const kept = await compare.rows("the links", (side) => databases.on(side, "auth"), rows);
  compare.note("the links", kept > 5 ? null : `are ${kept}`);
  for (const side of sides) {
    const found = await databases.on(side, "auth").query<{ row: string }>(rows);
    const odd = found.rows.filter(({ row }) => !row.endsWith(" true true"));
    compare.note("the links", odd.length === 0 ? null : `${odd.length} on ${side} hold what lets somebody in`);
  }

  await forget(bench);
  const answers = await atOnce(
    bench,
    "many at once",
    [200, 429],
    Array.from({ length: 12 }, () => asking(bench, vault)),
  );
  const given = answers.filter(({ status }) => status === 200).length;
  compare.note("many at once", given === 3 ? null : `gives ${given}`);

  const told = hosts.logs().slice(isolated) + hosts.exported();
  for (const [what, text] of [
    ["the secret", secret],
    ["what is kept of it", digest(secret)],
    ["an address", "drill-card-vault@"],
  ] as const)
    compare.note("the logs", told.includes(text) ? `hold ${what}` : null);
  compare.note("the logs", told.search(link) < 0 ? null : "hold a link");
  await bench.admit();
  const gone = { status: 404, ask: asking(bench, vault, { host: publicHost, origin: undefined }) };
  await compare.same("where it is no staging", gone.status, gone.ask, { relayed: true });
}
