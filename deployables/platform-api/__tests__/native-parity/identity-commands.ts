import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { JsonObject } from "@chase-sets/primitives/json";
import { atOnce, type Bench } from "./bench";
import { accounts, id, refusal, type CallerName, type Needs } from "./callers";
import type { Answer, Ask } from "./compare";
import { sides } from "./databases";
import { align, blocking, events, waiting } from "./identity-attempts";
import { account, invented, invitation, member, tell, user } from "./identity-fixtures";
import { invitations, members, users } from "./identity-members";
import { elsewhere, relied, without } from "./identity-memberships";
import { all, one } from "./identity-reads";

/** Names and addresses of nobody. None of it may be logged. */
export const strangers = ["Lantern Street Paper", "Ilse Marrowby", "ilse.marrowby@example.test", "5550100144"] as const;
const [shop, ilse, email, phone] = strangers;

const staff: CallerName = "platform admin";
type Method = "POST" | "PUT" | "DELETE";
export const does = (
  { at }: Bench,
  path: string,
  body?: unknown,
  caller: CallerName = staff,
  method: Method = "POST",
): Ask => at(path, caller, { method, ...(body === undefined ? {} : { body }) });

type Said = Readonly<{ version?: number; status?: string; error?: Readonly<{ code: string }> }>;

/** Asks, and says what status and version came of it and how many events it stored. */
export async function same(
  bench: Bench,
  name: string,
  status: number,
  ask: Ask,
  {
    version,
    is,
    stored = version === undefined ? 0 : 1,
  }: Readonly<{ version?: number; is?: string; stored?: number }> = {},
  door: "front" | "back" = "front",
) {
  const { compare } = bench;
  const before = await events(bench);
  const { native } = await compare.same(name, status, ask, { door });
  const made = (await events(bench)) - before;
  compare.note(name, made === stored ? null : `stored ${made}`);
  if (version === undefined) return;
  const said = native.json<Said>();
  const isSo = said.version === version && said.status === is;
  compare.note(name, isSo ? null : `is ${said.version} ${said.status}`);
}

const active = (version: number, stored = 1) => ({ version, is: "active", stored });
const suspended = (version: number, stored = 1) => ({ version, is: "suspended", stored });

export async function housed(bench: Bench) {
  const [made, named] = [id("acc", 300), id("acc", 301)];
  const good = { accountId: made, name: ` ${shop}\u00a0`, accountType: "business" };
  for (const [name, status, body] of [
    ["no JSON", 500, "{"],
    ["nothing", 500, ""],
    ["a list", 400, []],
    ["the id of a user", 400, { ...good, accountId: id("usr", 1) }],
    ["an odd id", 400, { ...good, accountId: "acc_a.b" }],
    ["an id that is too long", 400, { ...good, accountId: `acc_${"1".repeat(129)}` }],
    ["a name that turns the text", 400, { ...good, displayName: "a\u202eb" }],
    ["a name with a link", 400, { ...good, name: "http://example.test" }],
  ] as const)
    await same(bench, `an account made of ${name}`, status, does(bench, all, body));
  await same(bench, "an account that is made", 201, does(bench, all, good), active(1));
  const other = { accountId: named, name: "", accountType: "personal", displayName: ` ${shop} Two ` };
  await same(bench, "an account without a legal name", 201, does(bench, all, other), active(1), "back");
  await same(bench, "an account that is made again", 400, does(bench, all, good));

  const path = (of: string, what: string) => `${one(of)}/${what}`;
  const referred = { kind: "support-request", supportRequestId: id("sup", 5) };
  const why = { reason: "policy-violation", reference: referred };
  for (const [name, body] of [
    ["a list", []],
    ["a reason alone", { reason: "policy-violation" }],
    ["more than it takes", { ...why, note: null }],
    ["a reason to give it back", { ...why, reason: "appeal-upheld" }],
    ["a number for a reason", { ...why, reason: 1 }],
    ["a text for a reference", { ...why, reference: "x" }],
    ["another kind of reference", { ...why, reference: { ...referred, kind: "case" } }],
    ["the id of an account for a reference", { ...why, reference: { ...referred, supportRequestId: made } }],
    ["an odd reference", { ...why, reference: { ...referred, supportRequestId: "sup_1" } }],
  ] as const)
    await same(bench, `suspended with ${name}`, 400, does(bench, path(made, "suspend"), body));
  await same(bench, "an active account given back", 400, does(bench, path(made, "reactivate")));
  await same(bench, "suspended", 200, does(bench, path(made, "suspend"), why), suspended(2));
  await same(bench, "suspended again", 400, does(bench, path(made, "suspend"), why));
  await same(bench, "given back for a reason to suspend", 400, does(bench, path(made, "reactivate"), why));
  const back = { reason: "issue-resolved", reference: null };
  await same(bench, "given back", 200, does(bench, path(made, "reactivate"), back), active(3), "back");
  await same(bench, "suspended without a word", 200, does(bench, path(made, "suspend")), suspended(4), "back");
  await same(bench, "given back for nothing", 200, does(bench, path(made, "reactivate"), {}), active(5));
  for (const what of ["suspend", "reactivate"])
    for (const [name, of] of [
      ["nobody's", account.nobody],
      ["a closed", account.closed],
    ] as const)
      await same(bench, `${what} ${name} account`, 400, does(bench, path(of, what)));

  const badge = (of: string, badgeKey: unknown) => does(bench, path(of, "badges"), { badgeKey });
  const remove = (of: string, key: string) => does(bench, path(of, `badges/${key}`), undefined, staff, "DELETE");
  for (const [name, status, ask] of [
    ["no JSON", 500, does(bench, path(made, "badges"), "{")],
    ["nothing", 400, badge(made, undefined)],
    ["one nobody knows", 400, badge(made, "Trusted-Seller")],
    ["a hold on payouts", 400, badge(made, "manual-payout-review")],
    ["a founder's", 400, badge(made, "founding-account")],
    ["of nobody's account", 400, badge(account.nobody, "trusted-seller")],
    ["of a closed account", 400, badge(account.closed, "trusted-seller")],
    ["one nobody knows, removed", 400, remove(made, "x")],
    ["a hold on payouts, removed", 400, remove(made, "manual-payout-review")],
    ["a founder's, removed", 400, remove(made, "founding-account")],
    ["of nobody's account, removed", 400, remove(account.nobody, "trusted-seller")],
  ] as const)
    await same(bench, `a badge: ${name}`, status, ask);
  await same(bench, "a badge that is not there, removed", 200, remove(made, "trusted-seller"), active(5, 0));
  await same(bench, "a badge", 200, badge(made, "trusted-seller"), active(6));
  await same(bench, "a badge, again", 200, badge(made, "trusted-seller"), active(6, 0), "back");
  await same(bench, "a badge, removed", 200, remove(made, "trusted-seller"), active(7), "back");
  await same(bench, "a badge, removed again", 200, remove(made, "trusted-seller"), active(7, 0));
  await bench.sync();
  for (const of of [made, named]) await bench.compare.same(`${of} after all`, 200, bench.at(one(of), staff));
}

export async function peopled(bench: Bench) {
  const [made, other] = [id("usr", 400), id("usr", 401)];
  for (const side of sides)
    await bench.databases
      .on(side, "identity")
      .query("INSERT INTO identity_user_emails (email, user_id, contact_method_id) VALUES ($1, $2, $3)", [
        invented.wrenEmail,
        id("usr", 30),
        id("ctm", 1),
      ]);
  const good = {
    userId: made,
    displayName: ` ${ilse} `,
    givenName: null,
    primaryEmail: ` ${email.toUpperCase()}\u00a0`,
  };
  for (const [name, status, body] of [
    ["no JSON", 500, "{"],
    ["a list", 400, []],
    ["the id of an account", 400, { ...good, userId: accounts.owner }],
    ["no address", 400, { ...good, primaryEmail: undefined }],
    ["an empty address", 400, { ...good, primaryEmail: " " }],
    ["another's address", 409, { ...good, primaryEmail: invented.wrenEmail.toUpperCase() }],
  ] as const)
    await same(bench, `a person made of ${name}`, status, does(bench, users, body));
  await same(bench, "a person who is made", 201, does(bench, users, good), active(1));
  await same(bench, "a person who is made again", 400, does(bench, users, good));
  const second = { userId: other, displayName: "", familyName: ilse, primaryEmail: `x${email}` };
  await same(bench, "a person without a name", 201, does(bench, users, second), active(1), "back");
  await bench.sync();
  const taken = { ...good, userId: id("usr", 402) };
  await same(bench, "a person at the address of another", 409, does(bench, users, taken));

  const contacts = `${users}/${made}/contact-methods`;
  const reached = {
    contactMethodId: id("ctm", 400),
    contactMethodType: "phone",
    value: ` (${phone.slice(0, 3)}) ${phone.slice(3)}`,
  };
  for (const [name, status, body] of [
    ["no JSON", 500, "{"],
    ["a list", 400, []],
    ["the id of a person", 400, { ...reached, contactMethodId: made }],
    ["another's address", 409, { ...reached, contactMethodType: "email", value: `x${email}` }],
    ["the address they have", 400, { ...reached, contactMethodType: "email", value: email }],
  ] as const)
    await same(bench, `reached at ${name}`, status, does(bench, contacts, body));
  await same(bench, "reached by phone", 200, does(bench, contacts, reached), active(2));
  await same(bench, "reached by the same phone", 400, does(bench, contacts, { ...reached, value: `+1${phone}` }));
  const nobody = `${users}/${user.nobody}`;
  await same(
    bench,
    "nobody, reached by phone",
    400,
    does(bench, `${nobody}/contact-methods`, { ...reached, value: "1" }),
  );
  await bench.sync();
  const theirs = `${users}/${other}/contact-methods`;
  await same(bench, "reached by the phone of another", 409, does(bench, theirs, reached));

  const verify = (of: string, contact: string) => does(bench, `${users}/${of}/contact-methods/${contact}/verify`, "{");
  await same(bench, "an address nobody has, proved", 400, verify(made, id("ctm", 401)));
  await same(bench, "an address of nobody, proved", 400, verify(user.nobody, id("ctm", 400)));
  for (const contact of [`${other}-primary-email`, `${made}-primary-phone`, `${made}-primary-email-2`, made])
    await same(bench, `${contact}, proved`, 400, verify(made, contact));
  await same(bench, "a phone, proved", 200, verify(made, id("ctm", 400)), active(3), "back");
  await same(bench, "a phone, proved again", 200, verify(made, id("ctm", 400)), active(4));

  const ways = `${users}/${made}/auth-methods`;
  const drop = (way: string, of = ways) => does(bench, `${of}/${way}`, undefined, staff, "DELETE");
  await same(bench, "a way to sign in, no JSON", 500, does(bench, ways, "{"));
  await same(bench, "a way they have not, dropped", 200, drop("passkey"), active(6, 2));
  for (const [n, authMethod] of ["passkey", "sms-code"].entries())
    await same(bench, `${authMethod} to sign in`, 200, does(bench, ways, { authMethod }), active(7 + n));
  await same(bench, "a way they have", 200, does(bench, ways, { authMethod: "passkey" }), active(8, 0), "back");
  await same(bench, "a way, dropped", 200, drop("passkey"), active(9), "back");
  await same(bench, "a way, dropped again", 200, drop("passkey"), active(9, 0));
  await same(bench, "a way nobody knows, dropped", 400, drop("pigeon"));
  await same(bench, "a way of nobody, dropped", 400, drop("passkey", `${nobody}/auth-methods`));
  const nobodys = does(bench, `${nobody}/auth-methods`, { authMethod: "passkey" });
  await same(bench, "a way of nobody", 400, nobodys);

  const state = (what: string, of = made) => does(bench, `${users}/${of}/${what}`);
  await same(bench, "an active person given back", 400, state("reactivate"));
  await same(bench, "a suspended person", 200, state("suspend"), suspended(10));
  await same(bench, "a suspended person, again", 400, state("suspend"), {}, "back");
  await same(bench, "a person given back", 200, state("reactivate"), active(11), "back");
  for (const what of ["suspend", "reactivate"]) await same(bench, `nobody, ${what}`, 400, state(what, user.nobody));
  await same(bench, "the first address, proved", 200, verify(made, `${made}-primary-email`), active(12));
  await same(bench, "the first address, proved again", 200, verify(made, `${made}-primary-email`), active(13), "back");
  await same(bench, "the first address of nobody", 400, verify(user.nobody, `${user.nobody}-primary-email`));
  await bench.sync();
  for (const of of [made, other]) await bench.compare.same(`${of} after all`, 200, bench.at(`${users}/${of}`, staff));
}

export async function admitted(bench: Bench) {
  const made = id("mbr", 300);
  const good = { membershipId: made, userId: id("usr", 400), accountId: accounts.owner, roleKey: " viewer " };
  const ask = (body: unknown, caller: CallerName = "owner") => does(bench, members, body, caller);
  for (const [name, status, asked] of [
    ["no JSON", 500, ask("{")],
    ["a list", 400, ask([])],
    ["the id of a person", 400, ask({ ...good, membershipId: good.userId })],
    ["no person", 400, ask({ ...good, userId: undefined })],
    ["no account", 400, ask({ ...good, accountId: null })],
    ["another account", 403, ask({ ...good, accountId: accounts.stranger, roleKey: "x" })],
    ["no role", 400, ask({ ...good, roleKey: undefined })],
    ["a role nobody knows", 400, ask({ ...good, roleKey: "clerk" })],
    ["a role nobody may give", 400, ask({ ...good, roleKey: "platform-admin" }, staff)],
    ["a role above their own", 403, ask({ ...good, roleKey: "owner" }, "manager")],
  ] as const)
    await same(bench, `a member of ${name}`, status, asked);
  await same(bench, "a member", 201, ask(good, "manager"), active(1));
  await same(bench, "a member, again", 400, ask(good));
  const elsewhereToo = { ...good, membershipId: id("mbr", 301), accountId: id("acc", 300), roleKey: "owner" };
  await same(bench, "a member of another account", 201, ask(elsewhereToo, staff), active(1), "back");

  const waits = [id("ivt", 300), id("ivt", 301)];
  for (const invitationId of waits) {
    const invited = {
      invitationId,
      accountId: accounts.owner,
      email,
      roleKey: "viewer",
      expiresAt: "2027-06-30T00:00:00.000Z",
    };
    for (const side of sides)
      await tell(bench.databases.on(side, "identity"), "invitation", invitationId, [["created", invited]]);
  }
  const decline = (of: string, caller: CallerName = "owner") =>
    does(bench, `${invitations}/${of}/decline`, "{", caller);
  const [first, last] = waits as [string, string];
  await same(bench, "nobody's invitation, declined", 404, decline(invitation.nobody));
  await same(bench, "a stranger's invitation, declined", 403, decline(invitation["a stranger's"]));
  await same(bench, "an invitation, declined by a stranger", 403, decline(first, "stranger"));
  await same(bench, "an invitation, declined", 200, decline(first), { version: 2, is: "declined" });
  await same(bench, "an invitation, declined again", 400, decline(first), {}, "back");
  await same(
    bench,
    "an invitation, declined by staff",
    200,
    decline(last, staff),
    { version: 2, is: "declined" },
    "back",
  );
  await bench.sync();
  const seen = [`${members}/${made}`, `${invitations}/${first}`];
  for (const path of seen) await bench.compare.same(`${path} after all`, 200, bench.at(path, "owner"));
}

/** Who may do it: staff, whoever is of the account, or anybody with the permission. */
export type Who = "staff" | "theirs" | "anybody";

export async function commanders(bench: Bench) {
  const [own, nobody] = [one(accounts.owner), `${users}/${user.nobody}`];
  const routes: readonly (readonly [Method, string, Needs, Who, number, unknown?])[] = [
    ["POST", all, "accounts.manage", "staff", 400, {}],
    ["POST", `${own}/suspend`, "accounts.manage", "theirs", 400, []],
    ["POST", `${own}/reactivate`, "accounts.manage", "theirs", 400, []],
    ["POST", `${own}/close`, "accounts.manage", "theirs", 400, []],
    ["POST", `${own}/badges`, "accounts.manage", "staff", 400, {}],
    ["DELETE", `${own}/badges/x`, "accounts.manage", "staff", 400],
    ["POST", users, "security.platform.manage", "anybody", 400, {}],
    ["POST", `${nobody}/contact-methods`, "security.manage", "staff", 400, {}],
    ["POST", `${nobody}/contact-methods/${id("ctm", 1)}/verify`, "security.manage", "staff", 400, {}],
    ["POST", `${nobody}/auth-methods`, "security.manage", "staff", 400, { authMethod: "passkey" }],
    ["DELETE", `${nobody}/auth-methods/x`, "security.manage", "staff", 400],
    ["POST", `${nobody}/suspend`, "security.manage", "staff", 400, {}],
    ["POST", `${nobody}/reactivate`, "security.manage", "staff", 400, {}],
    ["POST", members, "memberships.manage", "anybody", 400, {}],
    ["POST", `${invitations}/${invitation.nobody}/decline`, "memberships.manage", "anybody", 404, {}],
  ];
  for (const [name, caller] of Object.entries(bench.fixture.callers))
    for (const [method, path, needs, who, status, body] of routes) {
      const isLet = who === "anybody" || name === staff || (who === "theirs" && !elsewhere.includes(name));
      const wanted = refusal(caller, needs) ?? (isLet ? status : 403);
      const ask = does(bench, path, body, name as CallerName, method);
      await bench.compare.same(`${method} ${path} by ${name}`, wanted, ask);
    }
  // Their own ways to sign in are their own to change, but for the last one.
  const ways = `${users}/${id("usr", 1)}/auth-methods`;
  for (const [name, body, method, status] of [
    ["added", { authMethod: "magic-link" }, "POST", 200],
    ["dropped", undefined, "DELETE", 409],
  ] as const) {
    const path = method === "DELETE" ? `${ways}/magic-link` : ways;
    await bench.compare.same(`a way of their own, ${name}`, status, does(bench, path, body, "owner", method));
    await bench.compare.same(`a way of another, ${name}`, 403, does(bench, path, body, "stranger", method));
  }
}

const context = {
  tenantId: "tnt_identity",
  audit: { performedByUserId: id("usr", 9), forAccountId: accounts.platform },
} as unknown as EventStoreContext;

/** What others were given for somebody ends before they do, and whoever comes second is told so. */
export async function rested(bench: Bench) {
  const { compare, databases } = bench;
  const [shopId, person, sought] = [id("acc", 310), id("usr", 410), id("mbr", 310)];
  const created = { accountId: shopId, name: shop, accountType: "personal" };
  await same(bench, "an account others rely on", 201, does(bench, all, created), active(1));
  const theirs = { userId: person, displayName: ilse, primaryEmail: `y${email}` };
  await same(bench, "a person others rely on", 201, does(bench, users, theirs), active(1));
  for (const key of [`account/${shopId}`, `user/${person}`]) await relied(bench, key);
  for (const [name, path, version] of [
    ["an account", `${one(shopId)}`, 1],
    ["a person", `${users}/${person}`, 1],
  ] as const) {
    const ask = does(bench, `${path}/suspend`);
    await without(bench, "event_configuration_guard_history", async () => {
      for (const door of ["front", "back"] as const)
        await same(bench, `${name} suspended while nobody can be asked, ${door}`, 409, ask, {}, door);
    });
    await same(bench, `${name} suspended`, 200, ask, suspended(version + 1));
    await same(bench, `${name} given back`, 200, does(bench, `${path}/reactivate`), active(version + 2));
  }

  const row = (stream: string) => (client: PgPoolClient) =>
    client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [stream]);
  const badge = does(bench, `${one(shopId)}/badges`, { badgeKey: "trusted-seller" });
  // Each says in its own words that somebody else was first.
  const told = ({ text }: Answer) => (text.includes('"code":"conflict"') ? "" : text);
  await blocking(bench, row(`identity.account-${shopId}`), () =>
    compare.same("an account that is held for long", 409, badge, { told }),
  );
  await align(bench);
  const scope = (client: PgPoolClient) =>
    client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 7168))", [
      JSON.stringify(["identity", "tnt_identity", "account", shopId]),
    ]);
  await blocking(bench, scope, () => same(bench, "an account that is locked for long", 500, badge));
  const member = { membershipId: sought, userId: person, accountId: shopId, roleKey: "owner" };
  await blocking(bench, scope, async (release) => {
    const asked = same(bench, "a member while the account is locked", 201, does(bench, members, member), active(1));
    await waiting(bench);
    await release();
    await asked;
  });

  /** Another writer is first, whose event the request did not see. */
  const overtaken = async (
    name: string,
    stream: string,
    version: number,
    type: string,
    payload: JsonObject,
    ask: Ask,
  ) => {
    const first = (client: PgPoolClient, side: (typeof sides)[number]) =>
      createPostgresEventStore({ pool: databases.on(side, "identity") }).appendToStreamsInTransaction(client, [
        { streamId: stream, expectedVersion: version, context, events: [{ eventType: type, payload }] },
      ]);
    await blocking(bench, first, async (release) => {
      const asked = compare.same(name, 409, ask);
      await waiting(bench);
      await release();
      await asked;
    });
    await align(bench);
  };
  const moved = { displayName: ilse, givenName: "", familyName: "" };
  const contact = { contactMethodId: id("ctm", 410), contactMethodType: "email", value: `z${email}` };
  const reach = does(bench, `${users}/${person}/contact-methods`, contact);
  await overtaken(
    "a person who changed meanwhile",
    `identity.user-${person}`,
    3,
    "identity.user.profile-updated",
    moved,
    reach,
  );
  await same(bench, "a person who changed before", 200, reach, active(5));
  const renamed = { name: shop, displayName: shop };
  await overtaken(
    "an account that changed meanwhile",
    `identity.account-${shopId}`,
    3,
    "identity.account.profile-updated",
    renamed,
    badge,
  );
  await same(bench, "an account that changed before", 200, badge, active(5));
  await bench.sync();
}

/** Many at once are one, whichever host is asked. */
export async function thronged(bench: Bench) {
  const [made, crowd] = [id("acc", 320), 12];
  const body = { accountId: made, name: shop, accountType: "personal" };
  const count = async (type: string) => {
    const sql = "SELECT event_id FROM event_store_events WHERE stream_id = $1 AND event_type = $2";
    const found = await bench.databases.on("native", "identity").query(sql, [`identity.account-${made}`, type]);
    return found.rows.length;
  };
  for (const [name, status, ask, type] of [
    ["many make one account", 201, does(bench, all, body), "identity.account.created"],
    ["many suspend one account", 200, does(bench, `${one(made)}/suspend`), "identity.account.suspended"],
    ["many close one account", 200, does(bench, `${one(made)}/close`), "identity.account.closed"],
  ] as const) {
    const answers = await atOnce(
      bench,
      name,
      [status, 400, 409],
      Array.from({ length: crowd }, () => ask),
    );
    const first = answers.filter((answer) => answer.status === status).length;
    const stored = await count(type);
    bench.compare.note(name, first === 1 && stored === 1 ? null : `${first} were first and ${stored} are stored`);
  }
}
