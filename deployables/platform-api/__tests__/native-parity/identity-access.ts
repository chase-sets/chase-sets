import type { Bench } from "./bench";
import { accounts, id, refusal, type CallerName } from "./callers";
import { account, herd, invented, invitation, key, listed, member, platformAgent, user } from "./identity-fixtures";
import { lists, own } from "./identity-members";

export const keys = "/api-keys";
export const hub = "/access-hub";
export const access = (accountId: string) => `${hub}/accounts/${accountId}`;
export const link = (userId: string) => `${hub}/users/${userId}/account`;

type Row = Readonly<Record<string, unknown>>;
type Home = Readonly<{ accounts: readonly Row[]; account_total: number; attention: Readonly<Record<string, Row[]>> }>;
type Access = Readonly<Record<string, readonly Row[] | number>>;

const proofs = [invented.verifier, invented.proof, "secret"];
const told = (text: string) => proofs.find((proof) => text.includes(proof));

export async function keyReads(bench: Bench) {
  const { compare, at } = bench;
  await lists(bench, keys, [
    ["", 9 + herd.size, 50],
    ["?limit=500", 9 + herd.size, 9 + herd.size],
    ["?limit=3&offset=2", 9 + herd.size, 3],
    ["?status=revoked", 20, 20],
    ["?status=REVOKED", 0, 0],
    ["?search=parity01", 1, 1],
    ["?search=KEY_PARITY", 9, 9],
    ["?search=wren", 1, 1],
    ["?search=50%25", 1, 1],
    ["?search=%C3%A9lan", 1, 1],
    ["?search=juniper", 4, 4],
    [`?search=${id("usr", 98)}`, 1, 1],
    ["?search=5e5e", 0, 0],
    [`?${own}`, 7, 7],
    [`?accountId=%20${accounts.owner}%C2%A0&status=revoked`, 1, 1],
    [`?accountId=${accounts.stranger}`, 4, 4],
    [`?accountId=${herd.account}&search=herd+01`, 1, 1],
    ["?accountId=%20", 9 + herd.size, 50],
    ["?accountId=nothing", 0, 0],
    // Whoever is no administrator has their own, by how they stand and by no search.
    ["", 4, 4, "owner"],
    [`?search=wren&accountId=${accounts.stranger}`, 4, 4, "owner"],
    ["?status=revoked", 1, 1, "owner"],
    ["?limit=2&offset=1", 4, 2, "owner"],
    ["", 1, 1, "stranger"],
  ]);
  for (const [name, one, administrator, owner, stranger] of [
    ["the owner's", key["made anew since"], 200, 200, 403],
    ["one that is revoked", key.revoked, 200, 200, 403],
    ["a colleague's", key["a viewer's, not yet due"], 200, 403, 403],
    ["of a user without a row", key["of a user without a row"], 200, 403, 403],
    ["a stranger's", key["a stranger's"], 200, 403, 200],
    ["one nobody has", key.nobody, 404, 404, 404],
    ["one with a space before it", `%20${key.revoked}`, 404, 404, 404],
    ["what it begins with", "key_parity01", 404, 404, 404],
    ["a word", "nothing", 404, 404, 404],
  ] as const)
    for (const [caller, status] of [
      ["platform admin", administrator],
      ["owner", owner],
      ["stranger", stranger],
    ] as const) {
      const title = `a key, ${name}, by ${caller}`;
      const { native } = await compare.same(title, status, at(`${keys}/${one}`, caller));
      compare.note(title, told(native.text) ? "tells what proves it" : null);
    }
}

export async function hubHome({ compare, at, fixture }: Bench) {
  /** The accounts shown, how many there are, and the invitations, members, keys and accounts that need somebody. */
  const home = async (query: string, caller: CallerName, want: readonly number[]) => {
    const title = `who has access${query} by ${caller}`;
    const { native } = await compare.same(title, 200, at(`${hub}${query}`, caller));
    const { accounts: shown, account_total, attention } = native.json<Home>();
    const is = [
      shown.length,
      account_total,
      attention.pending_invitations!.length,
      attention.memberships_awaiting_review!.length,
      attention.api_keys_needing_rotation!.length,
      attention.suspended_accounts!.length,
    ];
    compare.note(title, is.join() === want.join() ? null : `is ${is.join()}`);
    compare.note(title, told(native.text) ? "tells what proves something" : null);
    return attention;
  };
  const every = listed + 2;
  const everywhere = [25, 2, 4, 6] as const;
  for (const [query, shown, total] of [
    ["", 25, every],
    ["?search=", 25, every],
    ["?search=shelf", 25, listed],
    ["?search=shelf+0", 10, 10],
    ["?search=50%25", 1, 1],
    ["?search=%5C", 1, 1],
    ["?search=nobody", 1, 1],
    ["?search=%20quill%20", 0, 0],
    ["?limit=1&offset=5&status=closed", 25, every],
  ] as const)
    await home(query, "platform admin", [shown, total, ...everywhere]);
  const { api_keys_needing_rotation: due } = await home("", "platform admin", [25, every, ...everywhere]);
  const names = due!.map(({ api_key_id }) => api_key_id).join();
  const want = [key["old, without a stream"], key["old, by its stream"], key["Wren's"], key["the administrator's"]];
  compare.note("keys that are due", names === want.join() ? null : `are ${names}`);

  for (const caller of ["owner", "manager", "viewer", "fulfillment member", "agent"] as const) {
    const may = fixture.callers[caller].may!;
    const members = may.includes("memberships.view") ? [3, 1] : [0, 0];
    const attention = [...members, may.includes("security.manage") ? 3 : 0, 0];
    for (const [query, found] of [
      ["", 1],
      ["?search=QUILL", 1],
      ["?search=%20quill%C2%A0", 1],
      ["?search=paper+cards", 1],
      ["?search=trading", 1],
      ["?search=%25", 0],
      ["?search=shelf", 0],
    ] as const)
      await home(query, caller, [found, found, ...attention]);
  }
  // An account with a stream alone is not among them, and neither are the keys of its members.
  await home("", "stranger", [0, 0, 1, 1, 0, 0]);
  await home("", "recovery", [0, 0, 0, 0, 0, 0]);
}

export async function hubAccount({ compare, at }: Bench) {
  const lists = ["memberships", "users", "invitations", "api_keys", "audit_events"] as const;
  const totals = [
    "membership_total",
    "user_total",
    "invitation_total",
    "pending_invitation_total",
    "api_key_total",
    "active_api_key_total",
  ] as const;
  const look = async (accountId: string, query: string, caller: CallerName, rows: string, counts: string) => {
    const title = `who has access to ${accountId}${query.slice(0, 80)} by ${caller}`;
    const { native } = await compare.same(title, 200, at(`${access(accountId)}${query}`, caller));
    const read = native.json<Access>();
    const is = [lists.map((name) => (read[name] as readonly Row[]).length), totals.map((name) => read[name])];
    compare.note(title, is.join(" of ") === `${rows} of ${counts}` ? null : `has ${is.join(" of ")}`);
    compare.note(title, told(native.text) ? "tells what proves something" : null);
    return read;
  };
  for (const [query, caller] of [
    ["", "owner"],
    ["", "viewer"],
    ["", "agent"],
    ["", "platform admin"],
    [`?userId=${user.wren}&membershipId=${member.first}`, "owner"],
    // Not of this account, so they are not shown with it.
    [`?userId=${user.odd}&membershipId=${member.stranger}`, "owner"],
    [`?invitationId=${invitation["a stranger's"]}&apiKeyId=${key["a stranger's"]}`, "owner"],
  ] as const)
    await look(accounts.owner, query, caller, "7,4,5,7,24", "7,4,5,3,7,6");

  const all = "55,55,55,28,55,36";
  for (const [query, rows] of [
    ["", "50,50,50,50,0"],
    [`?userId=${herd.user(54)}`, "51,51,50,50,0"],
    [`?membershipId=${herd.member(54)}`, "51,51,50,50,0"],
    [`?userId=${herd.user(54)}&membershipId=${herd.member(54)}`, "51,51,50,50,0"],
    [`?userId=${herd.user(54)}&membershipId=${herd.member(53)}`, "52,52,50,50,0"],
    [`?userId=%20${herd.user(54)}%C2%A0`, "51,51,50,50,0"],
    [`?userId=${herd.user(54)}&userId=${herd.user(53)}`, "51,51,50,50,0"],
    [`?userId=${herd.user(3)}`, "50,50,50,50,0"],
    [`?invitationId=${herd.invitation(53)}`, "50,50,51,50,0"],
    [`?apiKeyId=${herd.key(54)}`, "50,50,50,51,0"],
    [`?invitationId=${herd.invitation(2)}&apiKeyId=${herd.key(1)}`, "50,50,50,50,0"],
    ["?userId=&membershipId=%20&invitationId=nothing&apiKeyId=%25", "50,50,50,50,0"],
    [`?userId=${"x".repeat(129)}&apiKeyId=${"x".repeat(128)}`, "50,50,50,50,0"],
    [`?userId=${user.wren}&apiKeyId=${key["Wren's"]}`, "50,50,50,50,0"],
  ] as const) {
    const { memberships } = await look(herd.account, query, "platform admin", rows, all);
    if (!query.startsWith(`?membershipId=${herd.member(54)}`)) continue;
    const [first] = memberships as readonly Row[];
    compare.note("the one that is asked for", first?.membership_id === herd.member(54) ? null : "is not the first");
  }
  for (const [name, accountId, administrator, owner, stranger] of [
    ["one with a stream alone", accounts.stranger, 404, 403, 404],
    ["one that is closed", account.closed, 404, 403, 403],
    ["one nobody has", account.nobody, 404, 403, 403],
    ["the owner's with a space before it", `%20${accounts.owner}`, 404, 403, 403],
    ["a word", "nothing", 404, 403, 403],
  ] as const)
    for (const [caller, status] of [
      ["platform admin", administrator],
      ["owner", owner],
      ["stranger", stranger],
    ] as const)
      await compare.same(`who has access to ${name}, by ${caller}`, status, at(access(accountId), caller));
}

export async function userLinks({ compare, at }: Bench) {
  for (const [name, userId, caller, account_id] of [
    // The one that changed last, of those that still are.
    ["the owner", id("usr", 1), "owner", accounts.stranger],
    ["the owner", id("usr", 1), "platform admin", accounts.stranger],
    ["one who was let go", id("usr", 98), "platform admin", accounts.owner],
    ["a viewer", id("usr", 2), "viewer", accounts.owner],
    ["one without a membership", id("usr", 3), "stranger", null],
    ["one nobody is", user.nobody, "platform admin", null],
    ["a word", "nothing", "platform admin", null],
  ] as const) {
    const title = `the account of ${name}, by ${caller}`;
    const { native } = await compare.same(title, 200, at(link(userId), caller));
    compare.note(title, native.text === JSON.stringify({ account_id }) ? null : `is ${native.text}`);
  }
  for (const [userId, caller] of [
    [id("usr", 1), "stranger"],
    [id("usr", 1), "manager"],
    [id("usr", 9), "owner"],
    [`%20${id("usr", 1)}`, "owner"],
    ["nothing", "owner"],
  ] as const)
    await compare.same(`the account of ${userId}, by ${caller}`, 403, at(link(userId), caller));
}

/** Whoever may look at accounts, at their own account and at themselves. */
export async function hubCallers({ compare, at, fixture }: Bench) {
  const elsewhere: readonly string[] = ["stranger", "recovery", platformAgent];
  for (const [name, caller] of Object.entries(fixture.callers)) {
    const is = (allowed: boolean) => refusal(caller, "accounts.view") ?? (allowed ? 200 : 403);
    const isOwner = name.startsWith("owner") || name.startsWith("agent") || name === "platform admin";
    for (const method of ["GET", "HEAD"])
      for (const [path, status] of [
        [access(accounts.owner), is(!elsewhere.includes(name))],
        [link(id("usr", 1)), is(isOwner)],
      ] as const)
        await compare.same(`${method} ${path} by ${name}`, status, at(path, name as CallerName, { method }));
  }
}
