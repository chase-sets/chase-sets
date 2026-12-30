import { invented, noted, session, sources } from "./auth-fixtures";
import { all, current, currentStaff, of, passkeys, password, providers } from "./auth-reads";
import { isIssued } from "./auth-signing-in";
import type { Bench } from "./bench";
import { accounts, id } from "./callers";
import type { Ask } from "./compare";
import { sides, type Side } from "./databases";
import * as fresh from "./freshness";
import type { Subscribed } from "./freshness";

/** What follows each source, in the order an answer names them. */
const follows: Readonly<Record<(typeof sources)[number], readonly Subscribed[]>> = {
  auth: [
    ["auth-session-projection", 1],
    ["auth-session-transactional-email-projection", 1],
  ],
  identity: [
    ["auth-identity-account-projection", 1],
    ["auth-identity-user-projection", 1],
    ["auth-identity-membership-projection", 1],
    ["auth-identity-invitation-projection", 1],
    ["auth-identity-account-capability-projection", 1],
  ],
  ordering: [["auth-agent-order-webhook-projection", 1]],
  fulfillment: [["auth-agent-order-webhook-projection", 1]],
  payments: [["auth-agent-order-webhook-projection", 1]],
};

/** What each read waits for: all of it, where nothing is named. */
const waits: readonly (readonly [path: string, on?: readonly string[]])[] = [
  [all],
  [of(session.current), ["auth-session-projection"]],
  [current, ["auth-session-projection", "auth-identity-user-projection", "auth-identity-membership-projection"]],
  [currentStaff, ["auth-session-projection", "auth-identity-user-projection", "auth-identity-membership-projection"]],
  [passkeys, ["auth-identity-user-projection"]],
  [password],
  [providers],
];

/** A read that names what was just stored waits for the projections it is made of. */
export async function readAfterWrite(bench: Bench) {
  const { compare } = bench;
  const everything = Object.fromEntries(sources.map((source) => [source, noted]));
  for (const [path] of waits)
    await compare.same(`${path} before anything was applied`, 503, fresh.after(bench, path, everything));
  // The permission is looked at behind the wait, and who is there before it.
  await compare.same("a viewer behind", 503, fresh.after(bench, all, everything, "viewer"));
  await compare.same("a guest behind", 503, fresh.after(bench, passkeys, everything, "checkout guest"));
  for (const path of [all, passkeys, password])
    await compare.same(`nobody behind ${path}`, 401, fresh.after(bench, path, everything, "nobody"));
  for (const path of [current, currentStaff, providers])
    await compare.same(`nobody behind ${path}`, 503, fresh.after(bench, path, everything, "nobody"));
  for (const source of sources) {
    const step = async (when: string, behind: readonly Subscribed[]) => {
      for (const [path, on] of waits) {
        const held = behind.some(([projection]) => on?.includes(projection) ?? true);
        await compare.same(`${path} ${when}`, held ? 503 : 200, fresh.after(bench, path, { [source]: noted }));
      }
    };
    await step(`before ${source}`, follows[source]);
    for (const [index, applied] of follows[source].entries()) {
      await fresh.applied(bench, "auth", source, noted, [applied]);
      await step(`with ${applied[0]} of ${source}`, follows[source].slice(index + 1));
    }
  }
  for (const [path, on] of waits) {
    const source = sources.find((one) => follows[one].some(([projection]) => on?.includes(projection) ?? true))!;
    await compare.same(`${path} when all is there`, 200, fresh.after(bench, path, everything));
    await compare.same(`${path} behind something newer`, 503, fresh.after(bench, path, { [source]: noted + 1 }));
    // Auth does not follow it.
    await compare.same(`${path} does not wait for the catalog`, 200, fresh.after(bench, path, { catalog: 99 }));
  }
  await compare.same("a viewer when all is there", 403, fresh.after(bench, all, everything, "viewer"));
  await compare.same("a guest when all is there", 403, fresh.after(bench, passkeys, everything, "checkout guest"));
}

/** A sign-in that is ended, as the reads tell it before and after that is applied. */
export async function ended(bench: Bench) {
  const { compare, at, databases } = bench;
  type Row = Readonly<{ session_id: string; status: string }>;
  const last = async () => {
    const positions = await Promise.all(
      sides.map(async (side) => {
        const sql = "SELECT max(global_position)::text AS last FROM event_store_events";
        return Number((await databases.on(side, "auth").query<{ last: string }>(sql)).rows[0]!.last);
      }),
    );
    compare.note("the last event", positions[0] === positions[1] ? null : `is ${positions.join(" and ")}`);
    return positions[0]!;
  };
  // The callers' own sign-ins, which were in their streams alone.
  await bench.sync();
  const { native } = await compare.same("sign-ins once applied", 200, at(`${all}?status=active`, "owner"));
  const { items } = native.json<Readonly<{ items: readonly Row[] }>>();
  const streamed = items.map(({ session_id }) => session_id).filter((one) => one < session.current);
  const other = streamed.find((one) => one !== id("ses", 1));
  compare.note("sign-ins once applied", other && streamed.length > 1 ? null : `are ${streamed.join(", ")}`);
  if (!other) return;

  const revoke = (caller: "owner" | "stranger") => at(`${of(other)}/revoke`, caller, { method: "POST", body: {} });
  await compare.same("ending somebody else's", 403, revoke("stranger"));
  await compare.same("ending one's own", 200, revoke("owner"));
  const position = await last();
  const { native: before } = await compare.same("one that ended, as its row has it", 200, at(of(other), "owner"));
  compare.note("one that ended, as its row has it", before.json<Row>().status === "active" ? null : "is over already");
  for (const path of [all, of(other)])
    await compare.same(`${path} before it is applied`, 503, fresh.after(bench, path, { auth: position }));
  await bench.sync();
  for (const path of [`${all}?status=revoked`, of(other)]) {
    const title = `${path} once it is applied`;
    const { native: told } = await compare.same(title, 200, fresh.after(bench, path, { auth: position }));
    const isTold = told.text.includes(other) && told.text.includes('"status":"revoked"');
    compare.note(title, isTold ? null : "is as it was");
  }
  await compare.same("ending it again", 200, revoke("owner"));
}

export async function relayed(bench: Bench) {
  const { compare, at } = bench;
  const relay = { relayed: true };
  const post = { method: "POST", body: {} };
  for (const [name, status, ask] of [
    ["removing a passkey, by nobody", 401, at(`${passkeys}/${id("pky", 1)}/remove`, "nobody", post)],
    ["registering a passkey, by nobody", 401, at(`${passkeys}/register`, "nobody", post)],
    ["changing a password, by nobody", 401, at(password, "nobody", post)],
    ["confirming a password, by nobody", 401, at(`${password}/confirm`, "nobody", post)],
    ["one passkey", 404, at(`${passkeys}/${id("pky", 1)}`, "owner")],
    ["what is no provider's", 404, at(`${providers}/nothing`, "nobody")],
    ["a provider nobody knows", 404, at("/social/nothing/start", "nobody")],
    ["giving a guest's address", 401, at("/guest-checkout/contact", "nobody", post)],
    // Our own services alone are told it, whoever's cookie comes along.
    ["a guest's address, by the guest", 401, at("/guest-checkout/contact", "checkout guest")],
    ["a guest's address, by the owner", 401, at("/guest-checkout/contact", "owner")],
    ["using a link, by null", 500, at("/magic-link/consume", "nobody", { method: "POST", body: "null" })],
    ["using a code, by null", 500, at("/phone-code/consume", "nobody", { method: "POST", body: "null" })],
    ["what is no part of a sign-in", 404, at(`${of(session.current)}/nothing`, "owner")],
    ["a path with a slash at its end", 404, at(`${all}/`, "owner")],
    ["a path nobody knows", 404, at("/nothing", "owner")],
    ["a method the path does not have", 404, at(all, "owner", { method: "DELETE" })],
  ] as const satisfies readonly (readonly [string, number, Ask])[])
    await compare.same(`relayed: ${name}`, status, ask, relay);

  await bench.restart({
    PLATFORM_API_NATIVE_EXCEPT: "GET /api/auth/sessions/{id},POST /api/auth/sessions/{id}/revoke",
  });
  const revoke = at(`${of(session.nobodys)}/revoke`, "owner", post);
  await compare.same("a change that was handed back", 404, revoke, relay);
  const move = at(`${of(session.nobodys)}/switch-account`, "owner", post);
  await compare.same("a change that was not handed back", 404, move);
  await compare.same("handed back", 200, at(of(session.current), "owner"), relay);
  await compare.same("not handed back", 200, at(all, "owner"));
  await bench.restart();
}

/** What both stored, and that nothing personal is in what the native host tells others. */
export async function stored({ compare, databases, fixture, hosts }: Bench) {
  for (const [table, key] of [
    ["event_store_events", "global_position"],
    ["event_store_streams", "stream_id"],
    ["event_configuration_guard_history", "role, key, sequence"],
    ["event_configuration_journal_heads", "role, key"],
    ["event_configuration_store_identity", "store_id"],
    ["identity_sessions", "session_id"],
    ["identity_session_tokens", "session_id"],
    ["identity_account_selection_tokens", "token_id"],
    ["identity_guest_checkout_tokens", "token_id"],
    ["identity_passkey_credentials", "credential_id"],
    ["auth_first_contact_proofs", "user_id"],
    ["auth_identity_accounts", "account_id"],
    ["auth_identity_users", "user_id"],
  ] as const) {
    const on = (side: Side) => databases.on(side, "auth");
    const rows = await compare.rows(table, on, `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${key}`);
    compare.note(`${table} at all`, rows > 0 ? null : "none");
  }
  // What was to be signed is another on each side.
  const asked = "SELECT (to_jsonb(row) - 'challenge_value')::text AS row FROM identity_auth_challenges row";
  await compare.rows("challenges", (side) => databases.on(side, "auth"), `${asked} ORDER BY challenge_id`);
  // Of a password that was hashed anew, only how.
  const how = "SELECT credential_id || ' ' || coalesce(set_aside_at::text, '') || ' ' || left(secret_hash, 22) AS row";
  const passwords = `${how} FROM identity_password_credentials ORDER BY credential_id`;
  await compare.rows("passwords", (side) => databases.on(side, "auth"), passwords);
  const given =
    "SELECT to_jsonb(row)::text AS row FROM event_configuration_guard_history row ORDER BY role, key, sequence";
  const closed = await compare.rows("closed grants", (side) => databases.on(side, "marketplace"), given);
  compare.note("closed grants at all", closed > 0 ? null : "none");
  const names = ["Member ", "under_score", "\u00c9clair"];
  const email = encodeURIComponent(invented.email.toUpperCase());
  const searched = ["Juniper", email, "nobody+trading", "under_s", "%C3%A9clair", "phone_code"];
  for (const [name, text, word] of [
    ["the logs", hosts.logs(), "HTTP request completed."],
    ["what was exported", hosts.exported(), "/api/auth/sessions/{id}"],
  ] as const) {
    compare.note(name, text.includes(word) ? null : `do not hold ${word}`);
    compare.note(name, isIssued(text) ? "hold what lets somebody in" : null);
    for (const secret of [...fixture.secrets, ...names, ...searched, accounts.owner, session.current, "example.test"])
      compare.note(name, text.includes(secret) ? `hold ${secret.slice(0, 12)}` : null);
  }
}
