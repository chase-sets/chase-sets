import { invented, manages, oddly, session, spare, unscoped, administers, capabilities, mover } from "./auth-fixtures";
import { current, currentStaff } from "./auth-reads";
import type { Bench } from "./bench";
import { accounts, id } from "./callers";
import { nativeHeaders } from "./compare";
import { sides } from "./databases";

type Told = Readonly<{ actor: Readonly<Record<string, unknown>> }>;
const reads = [current, currentStaff] as const;
const doors = ["front", "back"] as const;

/** Whoever asks is told who they are, or that they are nobody, with every member in the same place. */
export async function whoIsSignedIn(bench: Bench) {
  const { compare, at, fixture } = bench;
  for (const [name, { may }] of Object.entries(fixture.callers)) {
    const caller = name as keyof typeof fixture.callers;
    // The admin site knows people alone.
    const isPerson = !/agent|guest/.test(name) && name !== "member by Google";
    for (const [path, status] of [
      [current, may === null ? 401 : 200],
      [currentStaff, may === null || !isPerson ? 401 : 200],
    ] as const) {
      const title = `${path} to the ${name}`;
      const { native, typescript } = await compare.same(title, status, at(path, caller));
      // Where TypeScript says nothing, the native host says what it says everywhere.
      const kept = [native, typescript].map(({ headers }) => headers["cache-control"]).join(" and ");
      const wanted = path === currentStaff ? "no-store and no-store" : `${nativeHeaders["cache-control"]} and `;
      compare.note(title, kept === wanted ? null : `is kept by ${kept}`);
      if (status !== 200) continue;
      const { actor } = native.json<Told>();
      const permissions = JSON.stringify(actor.permissions);
      compare.note(title, permissions === JSON.stringify(may) ? null : "may do something else");
      compare.note(title, "sessionProvenance" in actor ? "says what is behind the sign-in" : null);
    }
  }
  const told = async (title: string, ask: Parameters<typeof compare.same>[2]) =>
    (await compare.same(title, 200, ask)).native.json<Told>().actor;
  const keys = (granted: unknown) => (granted as readonly { key: string }[] | undefined)?.map(({ key }) => key).join();
  const owner = await told("the owner's account and what it was granted", at(current, "owner"));
  const both = `${capabilities.first},${capabilities.second}`;
  compare.note("what the account was granted", keys(owner.capabilityAssignments) === both ? null : "is something else");
  const unverified = await told("one whose email is not verified", at(current, "recovery"));
  compare.note(
    "one whose email is not verified",
    !("capabilityAssignments" in unverified) && (unverified.withheldPermissions as unknown[]).length === 5
      ? null
      : "has too much or is not told what is withheld",
  );
  for (const [name, headers, scopes] of [
    ["an agent that manages the account", manages, "account:manage"],
    ["a platform admin's agent", administers, "account:manage"],
    ["an agent with odd scopes", oddly, "account:read,offers:write,operations:read"],
    ["an agent without a list of scopes", unscoped, ""],
  ] as const) {
    const { agentGrant } = await told(name, at(current, "nobody", { headers }));
    const is = (agentGrant as Readonly<{ scopes: readonly string[] }>).scopes.join();
    compare.note(name, is === scopes ? null : `has ${is}`);
    await compare.same(`${name}, on the admin site`, 401, at(currentStaff, "nobody", { headers }));
  }
  for (const [name, status] of [
    ["witness", 200],
    ["by Google", 401],
    ["by Google for staff", 200],
    ["by Facebook", 401],
  ] as const) {
    const { headers } = spare[name];
    await compare.same(`one who signed in as "${name}"`, 200, at(current, "nobody", { headers }));
    await compare.same(`"${name}" on the admin site`, status, at(currentStaff, "nobody", { headers }));
  }
  const { cookie } = spare["by Facebook"].headers;
  const guest = fixture.callers["checkout guest"].headers.cookie!;
  // Whose sign-in is over is a guest where they are one.
  const over = `${fixture.callers["revoked session"].headers.cookie}; ${guest}`;
  for (const [name, sent, isSignedIn] of [
    ["a guest who signed in", `${guest}; ${cookie}`, true],
    ["a guest whose sign-in is over", over, false],
  ] as const) {
    const actor = await told(name, at(current, "nobody", { headers: { cookie: sent } }));
    compare.note(name, (actor.roleKey === "guest-buyer") === isSignedIn ? "is told as the other" : null);
    await compare.same(`${name}, on the admin site`, 401, at(currentStaff, "nobody", { headers: { cookie: sent } }));
  }
  for (const path of reads) {
    const head = at(path, "owner", { method: "HEAD" });
    await compare.same(`${path} without its body`, 200, head);
    await compare.same(`${path} for another`, 200, at(`${path}?accountId=${accounts.stranger}&x=%zz`, "owner"));
  }
  compare.note("nobody's names", JSON.stringify(owner).includes(invented.juniper) ? "are told" : null);
  compare.note(
    "the sign-in",
    owner.sessionId === id("ses", 1) && owner.sessionId !== session.current ? null : "is other",
  );
}

/** What changes about somebody is told by both hosts from the next request on. */
export async function whoChanges(bench: Bench) {
  const { compare, at, databases } = bench;
  const { headers, sessionId } = spare.changing;
  const everywhere = async (when: string, status: 200 | 401, holds?: (actor: Told["actor"]) => boolean) => {
    for (const door of doors)
      for (const path of reads) {
        const title = `${path} ${when}, ${door}`;
        const { native } = await compare.same(title, status, at(path, "nobody", { headers }), { door });
        if (holds) compare.note(title, holds(native.json<Told>().actor) ? null : "is as it was");
      }
  };
  const run = async (sql: string, values: readonly unknown[]) => {
    for (const side of sides) await databases.on(side, "auth").query(sql, [...values]);
  };
  const user = id("usr", mover);
  await everywhere("as an owner", 200, ({ roleKey }) => roleKey === "owner");
  const moved = at(`/sessions/${sessionId}/switch-account`, "nobody", {
    method: "POST",
    headers,
    body: { accountId: accounts.stranger },
  });
  await compare.same("moving to another account", 200, moved);
  await everywhere("moved", 200, ({ roleKey, accountId }) => roleKey === "viewer" && accountId === accounts.stranger);
  const role = "UPDATE auth_identity_user_memberships SET role_key = $3 WHERE user_id = $1 AND account_id = $2";
  await run(role, [user, accounts.stranger, "manager"]);
  await everywhere("in another role", 200, ({ roleKey }) => roleKey === "manager");
  await run(role, [user, accounts.stranger, "nothing-of-the-sort"]);
  await everywhere("in a role nobody knows", 200, ({ permissions }) => (permissions as unknown[]).length === 0);
  await run(role, [user, accounts.stranger, "viewer"]);
  const membership = "UPDATE auth_identity_user_memberships SET status = $3 WHERE user_id = $1 AND account_id = $2";
  await run(membership, [user, accounts.stranger, "removed"]);
  await everywhere("without a membership", 401);
  await run(membership, [user, accounts.stranger, "active"]);
  const status = "UPDATE auth_identity_users SET status = $2 WHERE user_id = $1";
  await run(status, [user, "suspended"]);
  await everywhere("suspended", 401);
  await run(status, [user, "active"]);
  await everywhere("back", 200, ({ roleKey }) => roleKey === "viewer");
  await compare.same("signing out", 200, at("/sign-out", "nobody", { method: "POST", headers, body: {} }));
  await everywhere("signed out", 401);
}
