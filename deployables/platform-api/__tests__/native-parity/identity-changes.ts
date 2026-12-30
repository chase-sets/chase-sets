import type { Bench } from "./bench";
import { accounts, id } from "./callers";
import type { Ask } from "./compare";
import { sides, type Side } from "./databases";
import * as fresh from "./freshness";
import type { Subscribed } from "./freshness";
import { attempts, names, whole } from "./identity-attempts";
import { access, hub, keys, link } from "./identity-access";
import { shops } from "./identity-accounts";
import { account, invitation, key, member, noted, sources } from "./identity-fixtures";
import { invitations, members, users } from "./identity-members";
import { agreed, all, cohort, one, places, shown, wanted } from "./identity-reads";
import { complaint } from "./identity-reports";
import { unread as unreadable } from "./payments-reads";
import { chained } from "./pricing-configuration";

const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, "identity").query(sql, [...values]);
};

/** Streams nobody writes. */
export async function unread(bench: Bench) {
  const { compare, at } = bench;
  await compare.same("an account with an event nobody knows", 500, at(one(account.unreadable), "platform admin"));
  const twice = at(one(account["suspended while it was"]), "platform admin");
  await unreadable(bench, "an account suspended while it was", twice);
  const asked = at(`${invitations}/${invitation.unreadable}`, "owner");
  await compare.same("an invitation with an event nobody knows", 500, asked);

  const own = [
    ["account", accounts.stranger, "profile-updated", [shown, one(accounts.stranger), all]],
    ["user", id("usr", 3), "auth-method-enabled", [shown]],
    ["membership", id("mbr", 3), "role-changed", [shown]],
  ] as const;
  for (const [kind, one, event, paths] of own) {
    const rename = (from: string, to: string) =>
      everywhere(bench, "UPDATE event_store_events SET event_type = $1 WHERE stream_id = $2 AND event_type = $3", [
        `identity.${kind}.${to}`,
        `identity.${kind}-${one}`,
        `identity.${kind}.${from}`,
      ]);
    await rename(event, "renamed");
    for (const path of paths)
      await compare.same(`${path} with an event of the ${kind} nobody knows`, 500, at(path, "stranger"));
    await rename("renamed", event);
    for (const path of paths)
      await compare.same(`${path} with a ${kind} that is known again`, 200, at(path, "stranger"));
  }

  // A read that has a row looks at no stream of the account.
  await compare.same("an account with a row", 200, at(one(accounts.owner), "owner"));
}

/** What follows each source, in the order an answer names them. */
const follows: Readonly<Record<(typeof sources)[number], readonly Subscribed[]>> = {
  identity: [
    ["identity-account-projection", 1],
    ["identity-user-projection", 1],
    ["identity-membership-projection", 1],
    ["identity-invitation-projection", 1],
    ["identity-founders-cohort-projection", 1],
    ["identity-api-key-projection", 1],
    ["identity-consent-projection", 1],
    ["identity-consent-current-state-projection", 1],
    ["identity-user-preferences-projection", 1],
    ["identity-shipping-address-projection", 1],
    ["platform-policy-document-projection", 1],
  ],
  marketplace: [["identity-founder-claim-reaction", 1]],
  "platform-operations": [["identity-profile-redaction-reaction", 1]],
};

/** What each read waits for. One without a list waits for all of it. */
const waits: readonly (readonly [path: string, on?: readonly string[]])[] = [
  [shown, ["identity-account-projection", "identity-user-projection", "identity-membership-projection"]],
  [wanted],
  [agreed, ["identity-consent-projection", "identity-consent-current-state-projection"]],
  [all],
  [one(accounts.owner), ["identity-account-projection"]],
  [places(accounts.owner), ["identity-shipping-address-projection"]],
  [users],
  [`${users}/${id("usr", 1)}`, ["identity-user-projection"]],
  [members, ["identity-membership-projection"]],
  [`${members}/${member.first}`, ["identity-membership-projection"]],
  [invitations, ["identity-invitation-projection"]],
  [`${invitations}/${invitation.waiting}`, ["identity-invitation-projection"]],
  [keys, ["identity-api-key-projection"]],
  [`${keys}/${key.revoked}`, ["identity-api-key-projection"]],
  [hub],
  [
    access(accounts.owner),
    [
      "identity-account-projection",
      "identity-user-projection",
      "identity-membership-projection",
      "identity-invitation-projection",
      "identity-api-key-projection",
    ],
  ],
  [link(id("usr", 1))],
  [cohort],
  [`${attempts}?${whole}`],
];

/** A read that names what was just stored waits for the projections it is made of. */
export async function readAfterWrite(bench: Bench) {
  const { compare } = bench;
  const after = (path: string, seen: Readonly<Record<string, fresh.Seen>>): Ask => {
    const ask = fresh.after(bench, path, seen);
    return path === cohort ? { ...ask, path } : ask;
  };
  const everything = Object.fromEntries(sources.map((source) => [source, noted]));
  for (const [path] of waits) await compare.same(`${path} before anything was applied`, 503, after(path, everything));
  for (const source of sources) {
    const step = async (when: string, behind: readonly Subscribed[]) => {
      for (const [path, on] of waits) {
        const held = behind.some(([projection]) => on?.includes(projection) ?? true);
        await compare.same(`${path} ${when}`, held ? 503 : 200, after(path, { [source]: noted }));
      }
    };
    await step(`before ${source}`, follows[source]);
    for (const [index, applied] of follows[source].entries()) {
      await fresh.applied(bench, "identity", source, noted, [applied]);
      await step(`with ${applied[0]} of ${source}`, follows[source].slice(index + 1));
    }
  }
  for (const [path] of waits) {
    await compare.same(`${path} when all is there`, 200, after(path, everything));
    await compare.same(`${path} behind something newer`, 503, after(path, { identity: noted + 1 }));
    // Identity does not follow it.
    await compare.same(`${path} does not wait for auth`, 200, after(path, { auth: 99 }));
  }
}

/** Changes the TypeScript API makes, as the reads tell them before and after they are applied. */
export async function changed(bench: Bench) {
  const { compare, at, databases } = bench;
  const last = async () => {
    const positions = await Promise.all(
      sides.map(async (side) => {
        const sql = "SELECT max(global_position)::text AS last FROM event_store_events";
        return Number((await databases.on(side, "identity").query<{ last: string }>(sql)).rows[0]!.last);
      }),
    );
    compare.note("the last event", positions[0] === positions[1] ? null : `is ${positions.join(" and ")}`);
    return positions[0]!;
  };
  // What the fixture holds was never applied, and is not meant to be.
  await fresh.applied(bench, "identity", "identity", await last(), follows.identity);
  const put = (path: string, caller: "owner" | "stranger", body: unknown, headers = {}) =>
    at(path, caller, { method: "PUT", body, headers });
  const relayed = { relayed: true };
  const profile = { name: "Nobody and Daughters", displayName: "Nobody's Cards" };
  await compare.same("a profile that is changed", 200, put(one(accounts.owner), "owner", profile), relayed);
  await compare.same(
    "pages wanted another way",
    200,
    put(wanted, "owner", { colorMode: "light" }, { "Idempotency-Key": id("att", 1) }),
    relayed,
  );
  // What somebody said last counts before it is applied.
  const { native: soon } = await compare.same("pages wanted another way, at once", 200, at(wanted, "owner"));
  compare.note("pages wanted another way, at once", soon.text.includes('"colorMode":"light"') ? null : "are as before");
  const breaks = (from: string, to: string) =>
    everywhere(bench, "UPDATE event_store_events SET event_type = $1 WHERE stream_id = $2 AND event_type = $3", [
      `identity.user-preferences.${to}`,
      `identity.user-preferences-${id("usr", 1)}`,
      `identity.user-preferences.${from}`,
    ]);
  await breaks("updated", "renamed");
  await unreadable(bench, "pages wanted in a way nobody can read", at(wanted, "owner"));
  await breaks("renamed", "updated");
  const place = {
    label: "New",
    name: "Nobody",
    line1: "1 Nowhere Lane",
    city: "Nowhere",
    state: "NY",
    postalCode: "00000",
    makeDefault: true,
  };
  await compare.same(
    "a new address",
    201,
    at(places(accounts.owner), "owner", { method: "POST", body: place }),
    relayed,
  );
  const person = { displayName: "Nobody Else", givenName: "Nobody", familyName: "Else" };
  const [own, wren, asked] = [
    `${users}/${id("usr", 1)}`,
    `${members}/${member.wren}`,
    `${invitations}/${invitation.waiting}`,
  ];
  await compare.same("a name that is changed", 200, put(own, "owner", person), relayed);
  await compare.same("a role that is changed", 200, put(`${wren}/role`, "owner", { roleKey: "manager" }), relayed);
  const cancel = at(`${asked}/cancel`, "owner", { method: "POST", body: {} });
  await compare.same("an invitation that is cancelled", 200, cancel, relayed);
  const quiet = `${keys}/${key["old, by its stream"]}`;
  const revoke = at(`${quiet}/revoke`, "owner", { method: "POST", body: {} });
  await compare.same("a key that is revoked", 200, revoke, relayed);
  const cancelled = '"status":"cancelled"';
  const title = "an invitation as its stream has it";
  const { native: ahead } = await compare.same(title, 200, at(asked, "owner"));
  compare.note(title, ahead.text.includes(cancelled) ? null : "is as it was");
  const position = await last();
  const reads = [
    ...[one(accounts.owner), wanted, places(accounts.owner), shown, all, users, own, members, wren, asked],
    ...[keys, quiet, hub, access(accounts.owner)],
  ];
  const { native: before } = await compare.same("the profile as its row has it", 200, at(one(accounts.owner), "owner"));
  compare.note("the profile as its row has it", before.text.includes(profile.displayName) ? "is new already" : null);
  for (const path of reads)
    await compare.same(`${path} before it is applied`, 503, fresh.after(bench, path, { identity: position }));
  await bench.sync();
  for (const [path, word] of [
    [one(accounts.owner), profile.displayName],
    [wanted, '"colorMode":"light"'],
    [places(accounts.owner), place.line1],
    [shown, profile.displayName],
    [all, profile.displayName],
    [users, person.displayName],
    [own, person.displayName],
    [members, person.displayName],
    [wren, '"role_key":"manager"'],
    [asked, cancelled],
    [invitations, cancelled],
    [quiet, '"status":"revoked"'],
    [hub, profile.displayName],
    [access(accounts.owner), profile.displayName],
  ] as const) {
    const title = `${path} once it is applied`;
    const { native } = await compare.same(title, 200, fresh.after(bench, path, { identity: position }));
    compare.note(title, native.text.includes(word) ? null : "is as it was");
  }

  // An account without a row is told from its stream at once.
  await compare.same("a stranger's profile", 200, put(one(accounts.stranger), "stranger", profile), relayed);
  for (const path of [one(accounts.stranger), shown, all]) {
    const { native } = await compare.same(`${path} of a stream alone`, 200, at(path, "stranger"));
    compare.note(`${path} of a stream alone`, native.text.includes(profile.displayName) ? null : "is as it was");
  }
}

/** There are as many founders as there are numbers. */
export async function full(bench: Bench) {
  const { compare, at } = bench;
  await everywhere(
    bench,
    `INSERT INTO identity_founder_claims
        (account_id, founder_number, qualifying_act_type, qualifying_act_id, claimed_at, last_stream_version)
      SELECT 'acc_' || n, n, 'listing-created', 'lst_' || n, '2026-12-01', 1 FROM generate_series(1, 500) n
      ON CONFLICT DO NOTHING`,
  );
  const { native } = await compare.same("no founder numbers left", 200, { ...at(shown, "owner"), path: cohort });
  const told = '{"claimed":500,"cap":500,"remaining":0}';
  compare.note("no founder numbers left", native.text === told ? null : `is ${native.text}`);
}

export async function relayed(bench: Bench) {
  const { compare, at } = bench;
  const relay = { relayed: true };
  const post = { method: "POST", body: {} };
  for (const [name, status, ask] of [
    ["a key that is made", 401, at(keys, "nobody", post)],
    ["a key that is made anew", 404, at(`${keys}/${key.nobody}/rotate`, "owner", post)],
    ["a key that is revoked", 403, at(`${keys}/${key["made anew since"]}/revoke`, "stranger", post)],
    ["what came of another change", 200, at(`${attempts}?action=create`, "owner")],
    ["what came of a key", 200, at(`${attempts}?target=x&action=revoke-api-key`, "owner")],
    ["what came of a change, to nobody", 401, at(`${attempts}?action=create`, "nobody")],
    ["an account that is made", 401, at(all, "nobody", post)],
    ["an account that is suspended", 403, at(`${one(accounts.owner)}/suspend`, "stranger", post)],
    ["a user who is suspended", 403, at(`${users}/${id("usr", 3)}/suspend`, "owner", post)],
    ["a member who is let go", 404, at(`${members}/${member.nobody}/revoke`, "owner", post)],
    ["an invitation that is declined", 404, at(`${invitations}/${invitation.nobody}/decline`, "owner", post)],
    ["a badge that is given", 403, at(`${one(accounts.owner)}/badges`, "owner", post)],
    ["pages wanted another way", 401, at(wanted, "nobody", { method: "PUT", body: {} })],
    ["a consent", 401, at(agreed, "nobody", post)],
    ["what is no part of an account", 404, at(`${one(accounts.owner)}/nothing`, "owner")],
    ["a path with a slash at its end", 404, at(`${shown}/`, "owner")],
    // Nobody escapes a hyphen, so the native host leaves the path to the TypeScript API.
    ["an odd path", 200, at("/current%2Dactor-display", "owner")],
    ["a path nobody knows", 404, at("/nothing", "owner")],
    ["a method the path does not have", 404, at(shown, "owner", { method: "DELETE" })],
    ["a public path nobody knows", 401, { path: "/api/public/identity/nothing" }],
  ] as const satisfies readonly (readonly [string, number, Ask])[])
    await compare.same(`relayed: ${name}`, status, ask, relay);

  await bench.restart({ PLATFORM_API_NATIVE_EXCEPT: "GET /api/identity/accounts/{id}" });
  await compare.same("handed back", 200, at(one(accounts.owner), "owner"), relay);
  await compare.same("not handed back", 200, at(all, "owner"));
  await bench.restart();
}

/** Both sides have stored the same, and nothing personal is in what the native host tells others. */
export async function stored(bench: Bench) {
  const { compare, databases, fixture, hosts } = bench;
  for (const [table, key] of [
    ["event_store_events", "global_position"],
    ["event_store_streams", "stream_id"],
    ["event_configuration_store_identity", "store_id"],
    ["identity_account_profile_report_attempts", "attempt_key"],
    ["identity_accounts", "account_id"],
    ["identity_api_key_secrets", "api_key_id"],
    ["identity_api_keys", "api_key_id"],
    ["identity_consent_current_states", "subject_type, subject_id, policy_key"],
    ["identity_consents", "consent_id"],
    ["identity_founder_claims", "founder_number"],
    ["identity_invitations", "invitation_id"],
    ["identity_memberships", "membership_id"],
    ["identity_shipping_addresses", "created_at, shipping_address_id"],
    ["identity_user_preferences", "user_id"],
    ["identity_users", "user_id"],
  ] as const) {
    const on = (side: Side) => databases.on(side, "identity");
    const rows = await compare.rows(table, on, `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${key}`);
    compare.note(`${table} at all`, rows > 0 ? null : "none");
  }
  // What was closed before memberships changed. A digest is of all before it.
  const closed = ["identity", "marketplace"] as const;
  for (const context of closed)
    await compare.rows(
      `the journals of ${context}`,
      (side) => databases.on(side, context),
      `SELECT concat_ws(' ', role, key, sequence, record::text) AS row
        FROM event_configuration_guard_history ORDER BY role, key, sequence`,
    );
  await chained(bench, sides, closed);
  for (const [name, text, word] of [
    ["the logs", hosts.logs(), "HTTP request completed."],
    ["what was exported", hosts.exported(), "/api/identity/accounts/{id}"],
  ] as const) {
    compare.note(name, text.includes(word) ? null : `do not hold ${word}`);
    for (const secret of [...fixture.secrets, ...names, ...shops, complaint, accounts.owner, "example.test"])
      compare.note(name, text.includes(secret) ? `hold ${secret.slice(0, 12)}` : null);
  }
}
