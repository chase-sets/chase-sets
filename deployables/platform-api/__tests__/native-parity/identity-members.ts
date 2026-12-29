import type { Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import { invented, invitation, member, people, user } from "./identity-fixtures";

export const users = "/users";
export const members = "/memberships";
export const invitations = "/invitations";

type Row = Readonly<Record<string, unknown>>;
type Page = Readonly<{ items: readonly Row[]; total: number; count: number }>;
type Counted = readonly (readonly [query: string, total: number, count: number, caller?: CallerName])[];

export const own = `accountId=${accounts.owner}`;

/** Every list by what is asked of it, and how much of it there is. */
export async function lists({ compare, at }: Bench, path: string, asked: Counted) {
  for (const [query, total, count, caller = "platform admin"] of asked) {
    const title = `${path}${query} of ${caller}`;
    const told = (await compare.same(title, 200, at(`${path}${query}`, caller))).native.json<Page>();
    const is = [told.total, told.count, told.items.length].join();
    compare.note(title, is === [total, count, count].join() ? null : `are ${is}`);
  }
}

const mine = (query: string, total: number, count = total): Counted =>
  (["owner", "manager"] as const).map((caller) => [query, total, count, caller]);

export async function userReads(bench: Bench) {
  const { compare, at } = bench;
  await lists(bench, users, [
    ["", people, 50],
    ["?limit=500", people, people],
    ["?limit=2&offset=1", people, 2],
    ["?offset=100", people, 0],
    ["?status=suspended", 1, 1],
    ["?status=active&limit=1", people - 1, 1],
    ["?search=wren", 1, 1],
    ["?search=50%25", 1, 1],
    ["?search=_", 1, 1],
    ["?search=%5C", 1, 1],
    ["?search=%C3%A9CLAIR", 1, 1],
    ["?search=row", 5, 5],
    ["?search=EXAMPLE.TEST&limit=500", people - 2, people - 2],
    ["?search=wren&status=active", 0, 0],
    ["?search=google", 0, 0],
    // Whoever is no administrator is told of themselves, whatever they ask for.
    ["", 1, 1, "owner"],
    ["?search=wren&status=suspended&limit=0&offset=9", 1, 1, "owner"],
    ["", 0, 0, "stranger"],
  ]);
  for (const [name, one, administrator, owner] of [
    ["the owner", id("usr", 1), 200, 200],
    ["one with spaces around it", `%20${id("usr", 1)}%C2%A0`, 200, 200],
    ["one with all a row can hold", user.wren, 200, 403],
    ["one without an address", user.plain, 200, 403],
    ["one with odd letters", user.odd, 200, 403],
    ["one with a stream alone", id("usr", 3), 404, 403],
    ["one nobody is", user.nobody, 404, 403],
    ["an account", accounts.owner, 400, 400],
    ["a word", "nothing", 400, 400],
  ] as const) {
    await compare.same(`${name}, by an administrator`, administrator, at(`${users}/${one}`, "platform admin"));
    await compare.same(`${name}, by the owner`, owner, at(`${users}/${one}`, "owner"));
  }
  await compare.same("a stranger without a row", 404, at(`${users}/${id("usr", 3)}`, "stranger"));
  const { native } = await compare.same("Wren", 200, at(`${users}/${user.wren}`, "platform admin"));
  compare.note("Wren", native.text.includes(invented.wrenEmail) ? null : "has no address");
}

export async function memberReads(bench: Bench) {
  const { compare, at } = bench;
  await lists(bench, members, [
    ["", 65, 50],
    ["?limit=3&offset=2", 65, 3],
    ["?status=revoked", 2, 2],
    [`?${own}`, 7, 7],
    [`?accountId=%20${accounts.owner}%C2%A0`, 7, 7],
    [`?${own}&status=active&search=viewer`, 1, 1],
    ["?accountId=%20", 65, 50],
    ["?accountId=", 65, 50],
    ["?accountId=nothing", 0, 0],
    [`?accountId=${accounts.stranger}`, 2, 2],
    ["?search=wren", 1, 1],
    ["?search=quill", 8, 8],
    ["?search=platform-admin", 1, 1],
    ["?search=platform_admin", 0, 0],
    [`?search=${member.stranger}`, 1, 1],
    [`?search=${id("usr", 98)}`, 1, 1],
    ["?search=%25", 0, 0],
    // A search and another account are the administrator's to ask for.
    ...mine("", 7),
    ...mine("?limit=2&offset=1", 7, 2),
    ...mine("?status=revoked", 2),
    ...mine("?search=wren", 7),
    ...mine(`?accountId=${accounts.stranger}`, 7),
    ["", 2, 2, "stranger"],
    ["", 7, 7, "viewer"],
    ["", 0, 0, "recovery"],
  ]);
  for (const [name, one, administrator, owner, stranger] of [
    ["the owner's", member.first, 200, 200, 403],
    ["one with permissions", member.wren, 200, 200, 403],
    ["one whose user has no row", member.gone, 200, 200, 403],
    ["one whose account has no row", member.stranger, 200, 403, 200],
    ["the administrator's", member.platform, 200, 403, 403],
    ["one with a stream alone", id("mbr", 3), 404, 404, 404],
    ["one nobody has", member.nobody, 404, 404, 404],
    ["one with a space before it", `%20${member.first}`, 404, 404, 404],
    ["a user", id("usr", 1), 404, 404, 404],
    ["a word", "nothing", 404, 404, 404],
  ] as const)
    for (const [caller, status] of [
      ["platform admin", administrator],
      ["owner", owner],
      ["stranger", stranger],
    ] as const)
      await compare.same(`a membership, ${name}, by ${caller}`, status, at(`${members}/${one}`, caller));
}

export async function invitationReads(bench: Bench) {
  const { compare, at } = bench;
  await lists(bench, invitations, [
    ["", 62, 50],
    ["?limit=2&offset=61", 62, 1],
    ["?status=pending", 33, 33],
    ["?status=accepted", 1, 1],
    [`?${own}`, 5, 5],
    [`?${own}&status=declined`, 1, 1],
    ["?accountId=%20", 62, 50],
    ["?search=somebody.asked", 1, 1],
    ["?search=manager", 1, 1],
    ["?search=wren", 1, 1],
    ["?search=quill", 5, 5],
    ["?search=50%25", 1, 1],
    ["?search=what-proves", 0, 0],
    ...mine("", 5),
    ...mine("?limit=1&offset=1", 5, 1),
    ...mine("?status=declined", 1),
    ...mine("?search=wren", 5),
    ...mine(`?accountId=${accounts.stranger}`, 5),
    ["", 1, 1, "stranger"],
  ]);
  for (const [name, administrator, owner, stranger] of [
    ["waiting", 200, 200, 403],
    ["ahead of its row", 200, 200, 403],
    ["accepted", 200, 200, 403],
    ["a stream alone", 200, 200, 403],
    ["a row alone", 200, 200, 403],
    ["a stranger's", 200, 403, 200],
    ["a stranger's stream alone", 200, 403, 200],
    ["without an address", 404, 404, 404],
    ["never begun", 404, 404, 404],
    ["a row beside a stream that says less", 200, 403, 403],
    ["nobody", 404, 404, 404],
  ] as const)
    for (const [caller, status] of [
      ["platform admin", administrator],
      ["owner", owner],
      ["stranger", stranger],
    ] as const) {
      const title = `an invitation, ${name}, by ${caller}`;
      const { native } = await compare.same(title, status, at(`${invitations}/${invitation[name]}`, caller));
      compare.note(title, native.text.includes(invented.proof) ? "tells what proves it" : null);
    }
  for (const [one, status] of [
    [`%20${invitation.waiting}%C2%A0`, 200],
    ["ivt_", 404],
    [invitation.waiting.toUpperCase(), 400],
    [accounts.owner, 400],
    ["nothing", 400],
  ] as const)
    for (const caller of ["platform admin", "owner"] as const)
      await compare.same(`an invitation, ${one}, by ${caller}`, status, at(`${invitations}/${one}`, caller));
}
