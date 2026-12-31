import { atOnce, type Bench } from "./bench";
import { accounts, id, refusal, type CallerName, type Needs } from "./callers";
import { added, happened } from "./identity-accounts";
import { does, same, strangers, type Who } from "./identity-commands";
import { recorded } from "./identity-consents";
import { account, invitation, member, user } from "./identity-fixtures";
import { invitations, members, users } from "./identity-members";
import { alone, elsewhere, joined } from "./identity-memberships";
import { agreed, all, one, places } from "./identity-reads";

/** The changes that take a key, sent without one. What is made, moved or ended here is so on both sides. */
const staff: CallerName = "platform admin";
const [shop, ilse, email] = strangers;
const until = "2027-06-30T12:00:00.000Z";
const to =
  (is: string) =>
  (version: number, stored = 1) => ({ version, is, stored });
const [active, pending, revoked, withdrawn] = [to("active"), to("pending"), to("revoked"), to("withdrawn")] as const;

export async function named(bench: Bench) {
  const [person, nobody] = [`${users}/${id("usr", 401)}`, `${users}/${user.nobody}`];
  const names = { displayName: ` ${ilse}\u00a0`, givenName: null, familyName: " Marrowby " };
  const put = (path: string, body: unknown, caller = staff) => does(bench, path, body, caller, "PUT");
  await same(bench, "a person named by no JSON", 500, put(person, "{"));
  await same(bench, "a person named by nothing", 400, put(person, { ...names, displayName: "\ufeff " }));
  await same(bench, "nobody is named", 400, put(nobody, names));
  await same(bench, "nobody is named by nothing", 400, put(nobody, { displayName: "" }));
  await same(bench, "a person who is named", 200, put(person, names), active(2));
  await same(bench, "a person who is named the same", 200, put(person, names), active(3), "back");

  const own = one(id("acc", 301));
  const given = { name: ` ${shop} `, displayName: "A Shelf" };
  for (const [name, status, body] of [
    ["no JSON", 500, "{"],
    ["no legal name", 400, { ...given, name: " " }],
    ["neither", 400, { name: "", displayName: "" }],
    ["none to show", 400, { ...given, displayName: "\u00a0" }],
    ["a name that turns the text", 400, { ...given, displayName: "a\u202eb" }],
    ["a legal name with a link", 400, { name: "http://example.test" }],
  ] as const)
    await same(bench, `an account named by ${name}`, status, put(own, body));
  await same(bench, "an account that is named", 200, put(own, given), active(2));
  await same(bench, "an account that is named the same", 200, put(own, given), active(3), "back");
  await same(bench, "an account shown by its legal name", 200, put(own, { ...given, displayName: null }), active(4));
  await same(bench, "a closed account is named", 400, put(one(account.closed), given));
  await same(bench, "nobody's account is named", 400, put(one(account.nobody), given));
  await same(bench, "the account of a user is named", 400, put(one(user.wren), given));
}

export async function housed(bench: Bench) {
  const owner = id("acc", 301);
  const place = (n: number) => id("adr", 400 + n);
  const stream = `identity.shipping-address-book-${owner}`;
  // As many as `added` numbers from 60 on.
  const [first, second, third] = [id("adr", 160), id("adr", 161), id("adr", 162)];
  await happened(bench, stream, [
    added(100, "2026-11-01T00:00:00.000Z", true, owner),
    added(101, "2026-11-02T00:00:00.000Z", false, owner),
    added(102, "2026-11-03T00:00:00.000Z", false, owner),
  ]);
  const change = (what: string, address: string, caller = staff) =>
    does(bench, `${places(owner)}/${address}/${what}`, "{", caller);
  const [used, given] = [to("default-set"), to("archived")];
  for (const what of ["default", "archive"]) {
    await same(bench, `${what}: an address of nobody`, 400, change(what, place(1)));
    await same(bench, `${what}: the id of a user`, 400, change(what, user.wren));
    await same(bench, `${what}: by a stranger`, 403, change(what, user.wren, "stranger"));
  }
  await same(bench, "another usual address", 200, change("default", second), used(4));
  await same(bench, "the usual address, again", 200, change("default", second), used(4, 0), "back");
  await same(bench, "the usual address given up", 200, change("archive", second), given(5), "back");
  await same(bench, "the usual address given up, again", 200, change("archive", second), given(5, 0));
  await same(bench, "an address that was given up, used", 400, change("default", second));
  await same(bench, "the next one", 200, change("default", third), used(5, 0));
  await same(bench, "the first one", 200, change("default", first), used(6));
  await bench.sync();
  const kept = bench.at(`${places(owner)}?includeArchived=true`, staff);
  await bench.compare.same("the addresses after changes without a key", 200, kept);
}

export async function asked(bench: Bench) {
  const [made, past, blank] = [id("ivt", 320), id("ivt", 321), id("ivt", 322)];
  const good = {
    invitationId: made,
    accountId: accounts.owner,
    email: ` ${email.toUpperCase()} `,
    roleKey: " viewer\ufeff",
    expiresAt: until,
  };
  const ask = (body: unknown, caller: CallerName = "owner") => does(bench, invitations, body, caller);
  for (const [name, status, request] of [
    ["no JSON", 500, ask("{")],
    ["a list", 400, ask([])],
    ["the id of a user", 400, ask({ ...good, invitationId: user.wren })],
    ["no account", 400, ask({ ...good, accountId: undefined })],
    ["another account", 403, ask({ ...good, accountId: accounts.stranger, roleKey: "x" })],
    ["no role", 400, ask({ ...good, roleKey: undefined, expiresAt: undefined })],
    ["a role nobody may give", 400, ask({ ...good, roleKey: "platform-admin" }, staff)],
    ["a role above their own", 403, ask({ ...good, roleKey: "owner", expiresAt: undefined }, "manager")],
    ["no end", 400, ask({ ...good, expiresAt: undefined })],
    ["an end on no day", 400, ask({ ...good, expiresAt: "2027-02-30T00:00:00Z" })],
    ["an account nobody has", 404, ask({ ...good, accountId: account.nobody }, staff)],
  ] as const)
    await same(bench, `an invitation of ${name}`, status, request);
  await same(bench, "an invitation without a key", 201, ask(good), pending(1));
  await same(bench, "an invitation without a key, again", 400, ask(good), {}, "back");
  const over = { ...good, invitationId: past, expiresAt: "2026-12-01T00:00:00+02:00" };
  await same(bench, "an invitation that is over, by staff", 201, ask(over, staff), pending(1), "back");
  const unaddressed = ask({ ...good, invitationId: blank, email: "" }, staff);
  await same(bench, "an invitation without an address", 201, unaddressed, pending(1));

  const change = (what: string, of: string, body: unknown = { expiresAt: until }, caller: CallerName = "owner") =>
    does(bench, `${invitations}/${of}/${what}`, body, caller);
  for (const what of ["resend", "cancel"]) {
    await same(bench, `${what}: nobody's`, 404, change(what, invitation.nobody));
    await same(bench, `${what}: a stranger's`, 403, change(what, invitation["a stranger's"]));
    await same(bench, `${what}: the id of a user`, 400, change(what, user.wren));
  }
  await same(bench, "sent again with no JSON", 500, change("resend", invitation.nobody, "{"));
  await same(bench, "sent again with no end", 400, change("resend", made, {}));
  const cancelled = to("cancelled");
  await same(bench, "sent again", 200, change("resend", made), pending(2));
  await same(bench, "one that is over, sent again", 200, change("resend", past, undefined, staff), pending(2), "back");
  await same(bench, "one without an address, sent again", 404, change("resend", blank));
  await same(bench, "cancelled", 200, change("cancel", made, "{"), cancelled(3), "back");
  await same(bench, "cancelled again", 400, change("cancel", made));
  await same(bench, "sent again once cancelled", 400, change("resend", made), {}, "back");
  await bench.sync();
  for (const of of [made, past])
    await bench.compare.same(`${of} after all`, 200, bench.at(`${invitations}/${of}`, "owner"));
}

export async function moved(bench: Bench) {
  const [sought, boss] = [await joined(bench, 320, "viewer"), await joined(bench, 321, "owner")];
  await bench.sync();
  const role = (of: string, roleKey: unknown, caller: CallerName = "owner") =>
    does(bench, `${members}/${of}/role`, { roleKey }, caller, "PUT");
  const change = (what: string, of = sought, caller: CallerName = "owner") =>
    does(bench, `${members}/${of}/${what}`, "{", caller);
  for (const [name, status, request] of [
    ["no JSON", 500, does(bench, `${members}/${sought}/role`, "{", "owner", "PUT")],
    ["nobody", 404, does(bench, `${members}/${member.nobody}/role`, "{", "owner", "PUT")],
    ["the id of a user", 400, role(user.wren, "viewer")],
    ["no role", 400, role(sought, undefined)],
    ["a role nobody may give", 400, role(sought, "platform-admin", staff)],
    ["a role above their own", 403, role(sought, "owner", "manager")],
    ["a member above them", 403, role(boss, "viewer", "manager")],
    ["a member above them, let go", 403, change("revoke", boss, "manager")],
    ["a member above them, let in", 403, change("reinstate", boss, "manager")],
    ["a stranger's", 403, role(member.stranger, "x")],
    ["the role they have", 400, role(sought, "viewer")],
    ["somebody who is there, let in", 400, change("reinstate")],
    ["nobody, let go", 404, change("revoke", member.nobody)],
    ["nobody, let in", 404, change("reinstate", member.nobody)],
  ] as const)
    await same(bench, `a member: ${name}`, status, request);
  await same(bench, "another role", 200, role(sought, " fulfillment ", "manager"), active(2));
  await same(bench, "another role, again", 400, role(sought, "fulfillment"), {}, "back");
  await same(bench, "a member let go", 200, change("revoke"), revoked(3), "back");
  await same(bench, "a member let go, again", 400, change("revoke"));
  await same(bench, "another role of who is gone", 400, role(sought, "viewer"));
  await same(bench, "a member let in again", 200, change("reinstate", sought, staff), active(4));
  await same(bench, "a member let in again, twice", 400, change("reinstate"), {}, "back");
  await bench.sync();
  for (const path of [members, `${members}/${sought}`])
    await bench.compare.same(`${path} after changes without a key`, 200, bench.at(path, "owner"));
}

/** An account that is not closed keeps an owner. */
export async function kept(bench: Bench) {
  const [first, last] = [await joined(bench, 322, "owner"), await joined(bench, 323, "owner")];
  const theirs = await joined(bench, 324, "owner", account.closed);
  await bench.sync();
  const end = (of: string, caller: CallerName = "owner") => does(bench, `${members}/${of}/revoke`, undefined, caller);
  const role = (of: string, roleKey: string) => does(bench, `${members}/${of}/role`, { roleKey }, "owner", "PUT");
  await alone(bench, [first, last], async () => {
    await same(bench, "one of two owners let go", 200, end(first), revoked(2));
    // By the rows there are two still, and nobody can say whether that is so.
    for (const door of ["front", "back"] as const)
      await same(bench, `the last owner let go at once, ${door}`, 500, end(last), {}, door);
    await bench.sync();
    for (const door of ["front", "back"] as const) {
      await same(bench, `the last owner let go, ${door}`, 409, end(last), {}, door);
      await same(bench, `another role of the last owner, ${door}`, 409, role(last, "manager"), {}, door);
    }
    await same(bench, "the last owner made one", 400, role(last, "owner"));
    const back = does(bench, `${members}/${first}/reinstate`, undefined, "owner");
    await same(bench, "an owner let in again", 200, back, active(3), "back");
    await bench.sync();
    await same(bench, "one of two owners with another role", 200, role(last, "manager"), active(2));
    await bench.sync();
  });
  await same(bench, "the only owner of a closed account let go", 200, end(theirs, staff), revoked(2));
  await bench.sync();
}

export async function taken(bench: Bench) {
  const { compare } = bench;
  const [own, abroad, old, next] = [id("cns", 320), id("cns", 321), id("cns", 322), id("cns", 323)];
  await recorded(bench, own, { policy: "plain" });
  await recorded(bench, abroad, { policy: "plain-abroad", account: accounts.stranger });
  await recorded(bench, old, { policy: "plain-twice" });
  await bench.sync();
  const withdraw = (of: string, caller: CallerName = "owner") => does(bench, `${agreed}/${of}/withdraw`, "{", caller);
  for (const [name, status, request] of [
    ["the id of a user", 400, withdraw(user.wren)],
    ["nobody's", 404, withdraw(id("cns", 99))],
    ["somebody else's", 403, withdraw(own, "manager")],
    ["one from another account", 403, withdraw(abroad)],
    ["one that does not count", 409, withdraw(id("cns", 1))],
    ["one without a stream", 400, withdraw(id("cns", 2))],
  ] as const)
    await same(bench, `a consent taken back: ${name}`, status, request);
  await compare.same("a consent that was taken back before", 200, withdraw(id("cns", 6)));
  await same(bench, "a consent taken back", 200, withdraw(own), withdrawn(2));
  await same(bench, "a consent taken back, at once again", 200, withdraw(own), withdrawn(2, 0), "back");
  await bench.sync();
  await compare.same("a consent taken back, again", 200, withdraw(own));
  await recorded(bench, next, { policy: "plain-twice", version: "2" });
  for (const door of ["front", "back"] as const)
    await same(bench, `a consent while nobody can say whether it counts, ${door}`, 500, withdraw(old), {}, door);
  await bench.sync();
  await same(bench, "a consent that does not count any more", 409, withdraw(old));
  await same(bench, "the one that does", 200, withdraw(next), withdrawn(2), "back");
  await bench.sync();
}

export async function askers(bench: Bench) {
  const own = one(accounts.owner);
  const address = `${places(accounts.owner)}/${id("adr", 499)}`;
  const routes: readonly (readonly ["POST" | "PUT", string, Needs, Who, number, unknown])[] = [
    ["PUT", `${users}/${user.nobody}`, "security.manage", "staff", 400, { displayName: "x" }],
    ["PUT", own, "accounts.manage", "theirs", 400, { name: " " }],
    ["POST", `${address}/default`, "accounts.manage", "theirs", 400, {}],
    ["POST", `${address}/archive`, "accounts.manage", "theirs", 400, {}],
    ["POST", invitations, "memberships.manage", "anybody", 400, {}],
    ["POST", `${invitations}/${invitation.nobody}/resend`, "memberships.manage", "anybody", 404, {}],
    ["POST", `${invitations}/${invitation.nobody}/cancel`, "memberships.manage", "anybody", 404, {}],
    ["PUT", `${members}/${member.nobody}/role`, "memberships.manage", "anybody", 404, {}],
    ["POST", `${members}/${member.nobody}/revoke`, "memberships.manage", "anybody", 404, {}],
    ["POST", `${members}/${member.nobody}/reinstate`, "memberships.manage", "anybody", 404, {}],
    ["POST", `${agreed}/${id("cns", 99)}/withdraw`, "a caller", "anybody", 404, {}],
  ];
  for (const [name, caller] of Object.entries(bench.fixture.callers))
    for (const [method, path, needs, who, status, body] of routes) {
      const isLet = who === "anybody" || name === staff || (who === "theirs" && !elsewhere.includes(name));
      const wanted = refusal(caller, needs) ?? (isLet ? status : 403);
      const ask = does(bench, path, body, name as CallerName, method);
      await bench.compare.same(`${method} ${path} without a key by ${name}`, wanted, ask);
    }
}

/** Many at once are one, whichever host is asked. */
export async function flocked(bench: Bench) {
  const [sought, crowd] = [await joined(bench, 325, "viewer"), 12];
  await bench.sync();
  const end = does(bench, `${members}/${sought}/revoke`, undefined, "owner");
  const asks = Array.from({ length: crowd }, () => end);
  const answers = await atOnce(bench, "many let one member go", [200, 400, 409], asks);
  const first = answers.filter((answer) => answer.status === 200).length;
  const sql = "SELECT event_id FROM event_store_events WHERE stream_id = $1";
  const stream = `identity.membership-${sought}`;
  const stored = (await bench.databases.on("native", "identity").query(sql, [stream])).rows.length;
  const isOne = first === 1 && stored === 2;
  bench.compare.note("many let one member go", isOne ? null : `${first} were first and ${stored} are stored`);
}
