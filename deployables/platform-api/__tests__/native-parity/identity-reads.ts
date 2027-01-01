import { everyCaller, type Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import type { Answer } from "./compare";
import { account as kept, invented, listed, managingAgent, member, platformAgent } from "./identity-fixtures";
import { access, hub, keys, link } from "./identity-access";
import { invitations, members, users } from "./identity-members";

export const shown = "/current-actor-display";
export const wanted = "/preferences";
export const agreed = "/consents";
export const all = "/accounts";
export const one = (accountId: string) => `${all}/${accountId}`;
export const places = (accountId: string) => `${one(accountId)}/shipping-addresses`;
/** It is below another prefix than the rest. */
export const cohort = "/api/public/identity/founders-cohort";

type Row = Readonly<Record<string, unknown>>;
type Page = Readonly<{ items: readonly Row[]; total: number; count: number }>;

const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

export async function display({ compare, at }: Bench) {
  type Shown = Readonly<{ account: Row; membership: Row; user: Row }>;
  for (const [caller, name, badges, membership, user, email] of [
    ["owner", invented.cards, 2, [51, "manager"], invented.juniper, invented.email],
    ["owner by bearer", invented.cards, 2, [51, "manager"], invented.juniper, invented.email],
    ["manager", invented.cards, 2, [7, "manager"], null, ""],
    ["fulfillment member", invented.cards, 2, [8, "fulfillment"], "Row 8", null],
    ["viewer", invented.cards, 2, [2, "viewer"], "", "row-2@example.test"],
    ["stranger", invented.odoCards, 2, [3, "manager"], invented.odo, invented.odoEmail],
    ["recovery", null, 0, [4, "owner"], null, null],
    ["platform admin", "", 2, [9, "platform-admin"], "Row 9", "row-9@example.test"],
    ["agent of the catalog only", invented.cards, 2, [51, "manager"], invented.juniper, invented.email],
  ] as const) {
    const title = `what the ${caller} is shown as`;
    const told = (await compare.same(title, 200, at(shown, caller))).native.json<Shown>();
    const is = [
      told.account.display_name,
      (told.account.badges as readonly unknown[]).length,
      [told.membership.membership_id, told.membership.role_key],
      told.user.display_name,
      told.user.primary_email,
    ];
    const [n, role] = membership;
    compare.note(
      title,
      same(is, [name, badges, [id("mbr", n), role], user, email]) ? null : `is ${JSON.stringify(is)}`,
    );
  }
  await compare.same("what a guest is shown as", 200, at(shown, "checkout guest"));
  await compare.same("what nobody is shown as", 401, at(shown, "nobody"));
}

export async function account({ compare, at }: Bench) {
  for (const [name, accountId, status] of [
    ["one with a row", accounts.owner, 200],
    ["one with a stream alone", accounts.stranger, 200],
    ["one with unknown badges", accounts.platform, 200],
    ["one whose badges are gone", kept.removed, 200],
    ["one that is closed", kept.closed, 200],
    ["one without a legal name", kept.nameless, 200],
    ["one with badges given twice", kept.repeated, 200],
    ["one that is suspended", id("acc", 104), 200],
    ["one whose badges are no list", id("acc", 106), 200],
    ["one with spaces around it", `%20${accounts.owner}%C2%A0`, 200],
    ["one without a type", kept["without a type"], 404],
    ["one that was never begun", kept["never begun"], 404],
    ["one nobody has", kept.nobody, 404],
    ["one in small letters", accounts.owner.toLowerCase(), 404],
    ["a prefix alone", "acc_", 404],
    ["a user", id("usr", 1), 400],
    ["capitals", accounts.owner.toUpperCase(), 400],
    ["a word", "nothing", 400],
  ] as const) {
    await compare.same(`${name}, by an administrator`, status, at(one(accountId), "platform admin"));
    const own = status === 400 || accountId.includes(accounts.owner);
    await compare.same(`${name}, by an owner`, own ? status : 403, at(one(accountId), "owner"));
  }
  for (const [caller, accountId, status] of [
    ["viewer", accounts.owner, 200],
    ["agent", accounts.owner, 200],
    ["stranger", accounts.stranger, 200],
    ["stranger", accounts.owner, 403],
    ["recovery", accounts.recovery, 404],
    ["platform admin's agent of the catalog only", accounts.owner, 403],
  ] as const satisfies readonly (readonly [CallerName, string, number])[])
    await compare.same(`${accountId} by ${caller}`, status, at(one(accountId), caller));

  const title = "what is kept back of an account";
  const { native } = await compare.same(title, 200, at(one(accounts.owner), "platform admin"));
  compare.note(title, native.text.includes("enforcement") || native.text.includes(invented.note) ? "is told" : null);
}

export async function accountList({ compare, at }: Bench) {
  const page = async (query: string, caller: CallerName = "platform admin") => {
    const { native } = await compare.same(`accounts by ${query} of ${caller}`, 200, at(`${all}${query}`, caller));
    return native.json<Page>();
  };
  const counts = async (query: string, total: number, count: number, caller?: CallerName) => {
    const told = await page(query, caller);
    const is = [told.total, told.count, told.items.length];
    compare.note(`accounts by ${query}`, same(is, [total, count, count]) ? null : `are ${is}`);
  };
  const every = listed + 2;
  for (const [query, total, count] of [
    ["", every, 50],
    ["?limit=500", every, every],
    ["?limit=501", every, every],
    ["?limit=3", every, 3],
    ["?limit=3&offset=3", every, 3],
    ["?limit=2.9&offset=1.9", every, 2],
    ["?limit=0", every, 50],
    ["?limit=-1", every, 1],
    ["?limit=ten&offset=ten", every, 50],
    ["?limit=0x10", every, 16],
    ["?limit=%201e1%20", every, 10],
    ["?limit=Infinity", every, 50],
    ["?limit=5&limit=6", every, 5],
    ["?offset=50", every, every - 50],
    ["?offset=-5&limit=2", every, 2],
    ["?offset=99999", every, 0],
    ["?status=suspended", 6, 6],
    ["?status=closed", 6, 6],
    ["?status=Closed", 0, 0],
    ["?status=&limit=500", every, every],
    ["?status=active&search=shelf&limit=1", 45, 1],
    ["?search=", every, 50],
    ["?search=50%25", 1, 1],
    ["?search=50+", 1, 1],
    ["?search=_", 1, 1],
    ["?search=%5C", 1, 1],
    ["?search=%25", 1, 1],
    ["?search=%C3%A9clair", 1, 1],
    ["?search=%20", every, 50],
    ["?search=nobody", 1, 1],
    ["?search=quill&search=nobody+knows", 1, 1],
    ["?search=%27%3B--", 0, 0],
    ["?search=%zz", 0, 0],
    ["?accountId=x&policy=y", every, 50],
  ] as const)
    await counts(query, total, count);
  // Whoever is no administrator has one account, whatever they ask for.
  for (const query of ["", "?search=shelf", "?status=closed&limit=0&offset=9"]) {
    for (const caller of ["owner", "viewer", "stranger", "agent"] as const) await counts(query, 1, 1, caller);
    await counts(query, 0, 0, "recovery");
  }
}

export async function addresses({ compare, at }: Bench) {
  const labels = ({ json }: Answer) => json<Page>().items.map(({ label }) => label);
  const usual = ["the usual one", "newest", "a", "b", "C"];
  for (const [query, told] of [
    ["", usual.length],
    ["?includeArchived=true", usual.length + 2],
    ["?includeArchived=true&includeArchived=false", usual.length + 2],
    ["?includeArchived=%74rue", usual.length + 2],
    ["?includeArchived=TRUE", usual.length],
    ["?includeArchived=1", usual.length],
    ["?includeArchived=", usual.length],
    ["?limit=1&offset=1&status=x", usual.length],
  ] as const)
    for (const caller of ["owner", "viewer", "agent", "platform admin"] as const) {
      const title = `addresses${query} by ${caller}`;
      const { native } = await compare.same(title, 200, at(`${places(accounts.owner)}${query}`, caller));
      const is = labels(native);
      compare.note(title, is.length === told && is.includes("newest") ? null : `are ${is}`);
    }
  const { native } = await compare.same("one address", 200, at(places(accounts.stranger), "stranger"));
  compare.note("one address", native.text.includes(invented.odo) ? null : `is ${native.text}`);
  for (const [name, accountId, caller, status] of [
    ["another's", accounts.stranger, "owner", 403],
    ["another's", accounts.owner, "stranger", 403],
    ["another's", accounts.stranger, "platform admin", 200],
    ["none", accounts.recovery, "recovery", 200],
    ["no account's", kept.nobody, "platform admin", 200],
    ["a user's", id("usr", 1), "owner", 400],
    ["a user's", id("usr", 1), "platform admin", 400],
  ] as const)
    await compare.same(`addresses, ${name}, by ${caller}`, status, at(places(accountId), caller));
}

export async function consents({ compare, at }: Bench) {
  for (const [query, total, count] of [
    ["", 6, 6],
    ["?limit=2", 6, 2],
    ["?limit=2&offset=5", 6, 1],
    ["?status=withdrawn", 1, 1],
    ["?status=recorded", 5, 5],
    ["?search=100%25", 1, 1],
    ["?search=seller_", 2, 2],
    ["?search=V2", 1, 1],
    ["?search=account", 2, 2],
    ["?search=account&status=withdrawn", 0, 0],
    ["?userId=x", 6, 6],
  ] as const) {
    const title = `consents${query}`;
    const told = (await compare.same(title, 200, at(`${agreed}${query}`, "owner"))).native.json<Page>();
    compare.note(title, same([told.total, told.count], [total, count]) ? null : `are ${told.total}, ${told.count}`);
    if (query !== "") continue;
    const current = told.items.filter(({ is_current }) => is_current === true).length;
    // The one from before there were accounts counts for nobody any more.
    compare.note("current consents", current === 3 ? null : `are ${current}`);
  }
  for (const caller of ["manager", "viewer", "stranger", "agent of payouts only", "checkout guest"] as const)
    await compare.same(`consents of the ${caller}`, 200, at(agreed, caller));
}

export async function preferences({ compare, at }: Bench) {
  for (const [caller, mode] of [
    ["owner", "dark"],
    ["agent", "dark"],
    ["stranger", ""],
    ["viewer", "system"],
    ["checkout guest", "system"],
  ] as const) {
    const title = `how the ${caller} wants pages`;
    const { native } = await compare.same(title, 200, at(wanted, caller));
    const { colorMode } = native.json<Row>();
    compare.note(title, colorMode === mode ? null : `is ${colorMode}`);
  }
  await compare.same("how somebody else wants pages", 200, at(`${wanted}?userId=${id("usr", 1)}`, "viewer"));
}

/** What an agent may change is not what it may look at: a read needs the permission to view where there is one. */
export async function agents({ compare, at, fixture }: Bench) {
  const manages = fixture.callers[managingAgent as CallerName].may!;
  const views = fixture.callers.agent.may!;
  const is = [
    manages.includes("accounts.view"),
    manages.includes("accounts.manage"),
    views.includes("accounts.manage"),
  ];
  compare.note("the agents", same(is, [false, true, false]) ? null : `may ${is}`);
  for (const [path, managing, viewing] of [
    [all, 403, 200],
    [one(accounts.owner), 403, 200],
    [places(accounts.owner), 403, 200],
    [members, 403, 200],
    [`${members}/${member.first}`, 403, 200],
    [hub, 403, 200],
    [access(accounts.owner), 403, 200],
    [link(id("usr", 1)), 403, 200],
    [users, 200, 403],
    [`${users}/${id("usr", 1)}`, 200, 403],
    [invitations, 200, 403],
    [keys, 200, 403],
    [shown, 200, 200],
  ] as const) {
    await compare.same(`${path} by an agent that manages`, managing, at(path, managingAgent as CallerName));
    await compare.same(`${path} by an agent that views`, viewing, at(path, "agent"));
  }
}

/** An agent acts for the member and the account that linked it, whatever the member's role is. */
export async function agentOfAnAdministrator({ compare, at }: Bench) {
  const by = platformAgent as CallerName;
  const [self, other] = [id("usr", 9), id("usr", 1)];
  for (const [path, status] of [
    [all, 200],
    [`${all}?search=shelf&status=active`, 200],
    [users, 200],
    [`${users}?search=row`, 200],
    [`${users}/${self}`, 200],
    [members, 200],
    [`${members}?accountId=${accounts.owner}`, 200],
    [invitations, 200],
    [`${invitations}?accountId=${accounts.owner}`, 200],
    [keys, 200],
    [`${keys}?accountId=${accounts.owner}`, 200],
    [hub, 200],
    [link(self), 200],
    [shown, 200],
    [one(accounts.owner), 403],
    [places(accounts.owner), 403],
    [`${users}/${other}`, 403],
    [`${members}/${member.first}`, 403],
    [access(accounts.owner), 403],
    [link(other), 403],
  ] as const) {
    const title = `${path} by ${platformAgent}`;
    const { native } = await compare.same(title, status, at(path, by));
    const elsewhere = [accounts.owner, accounts.stranger, other].filter((it) => native.text.includes(it));
    compare.note(title, elsewhere.length === 0 ? null : `tells of ${elsewhere}`);
  }
}

export async function callers(bench: Bench) {
  const manages = { needs: "memberships.manage" } as const;
  await everyCaller(bench, "a caller", [
    ["GET", shown, 200],
    ["GET", wanted, 200],
    ["GET", agreed, 200],
    ["GET", `${all}?limit=2`, 200, { needs: "accounts.view" }],
    ["GET", one("nothing"), 400, { needs: "accounts.view" }],
    ["GET", places("nothing"), 400, { needs: "accounts.view" }],
    ["GET", `${users}?limit=2`, 200, { needs: "security.manage" }],
    ["GET", `${users}/nothing`, 400, { needs: "security.manage" }],
    ["GET", `${members}?limit=2`, 200, { needs: "memberships.view" }],
    ["GET", `${members}/nothing`, 404, { needs: "memberships.view" }],
    ["GET", `${invitations}?limit=2`, 200, manages],
    ["GET", `${invitations}/nothing`, 400, manages],
    ["GET", `${keys}?limit=2`, 200, { needs: "security.manage" }],
    ["GET", `${keys}/nothing`, 404, { needs: "security.manage" }],
    ["GET", hub, 200, { needs: "accounts.view" }],
  ]);
  const { compare, fixture } = bench;
  for (const [name, { headers, may }] of Object.entries(fixture.callers))
    for (const method of ["GET", "HEAD"]) {
      const status = may === null ? 401 : 200;
      const { native } = await compare.same(`${method} founders by ${name}`, status, { method, path: cohort, headers });
      if (method === "HEAD" || status === 401) continue;
      const told = '{"claimed":2,"cap":500,"remaining":498}';
      compare.note(`${method} founders by ${name}`, native.text === told ? null : `are ${native.text}`);
    }
}
