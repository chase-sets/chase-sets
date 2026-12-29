import type { Bench } from "./bench";
import { accounts, id, refusal, type CallerName } from "./callers";
import { discreet } from "./identity-discreet";
import { account, herd, invented, invitation, key, listed, member, platformAgent, user } from "./identity-fixtures";
import { lists, own } from "./identity-members";

export const keys = "/api-keys";
export const hub = "/access-hub";
export const access = (accountId: string) => `${hub}/accounts/${accountId}`;
export const link = (userId: string) => `${hub}/users/${userId}/account`;

type Row = Readonly<Record<string, unknown>>;
type Home = Readonly<{ accounts: readonly Row[]; account_total: number; attention: Readonly<Record<string, Row[]>> }>;
type Access = Readonly<Record<string, readonly unknown[] | number | null>>;

const proofs = [invented.verifier, invented.proof, "secret"];
const told = (text: string) => proofs.find((proof) => text.includes(proof));

export async function keyReads(bench: Bench) {
  const { compare, at } = bench;
  await lists(bench, keys, [
    ["", 10 + herd.size, 50],
    ["?limit=500", 10 + herd.size, 10 + herd.size],
    ["?limit=3&offset=2", 10 + herd.size, 3],
    ["?status=revoked", 20, 20],
    ["?status=REVOKED", 0, 0],
    ["?search=parity01", 1, 1],
    ["?search=KEY_PARITY", 10, 10],
    ["?search=wren", 1, 1],
    ["?search=50%25", 1, 1],
    ["?search=%C3%A9lan", 1, 1],
    ["?search=juniper", 4, 4],
    [`?search=${id("usr", 98)}`, 1, 1],
    ["?search=5e5e", 0, 0],
    [`?${own}`, 8, 8],
    [`?accountId=%20${accounts.owner}%C2%A0&status=revoked`, 1, 1],
    [`?accountId=${accounts.stranger}`, 4, 4],
    [`?accountId=${herd.account}&search=herd+01`, 1, 1],
    ["?accountId=%20", 10 + herd.size, 50],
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

export async function hubHome(bench: Bench) {
  const { compare, at, fixture } = bench;
  /** The accounts shown, how many there are, and the invitations, members, keys and accounts that need somebody. */
  const home = async (query: string, caller: CallerName, want: readonly number[]) => {
    const title = `who has access${query} by ${caller}`;
    const native = await discreet(bench, title, 200, at(`${hub}${query}`, caller));
    if (native === null) return {};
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
  const names = due?.map(({ api_key_id }) => api_key_id).join();
  const want = [key["old, without a stream"], key["old, by its stream"], key["Wren's"], key["the administrator's"]];
  compare.note("keys that are due", names === want.join() ? null : `are ${names}`);

  for (const [caller, invited, keysDue] of [
    ["owner", 3, 3],
    ["manager", 3, 0],
    // An owner whose email is not verified manages keys and not members.
    ["member by Google", 0, 3],
    ["viewer", 0, 0],
    ["fulfillment member", 0, 0],
    ["agent", 0, 0],
  ] as const) {
    const may = fixture.callers[caller].may!;
    const manages = [may.includes("memberships.manage"), may.includes("security.manage")].join();
    compare.note(`the ${caller}`, manages === [invited > 0, keysDue > 0].join() ? null : `manages ${manages}`);
    const attention = [invited, 1, keysDue, 0];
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
    const { memberships_awaiting_review: waiting } = await home("", caller, [1, 1, ...attention]);
    const isReached = waiting?.some((row) => row.user_primary_email !== null) ?? false;
    const title = `where a member who waits is reached, for ${caller}`;
    compare.note(title, isReached === invited > 0 ? null : isReached ? "is told" : "is not told");
  }
  // An account with a stream alone is not among them, and neither are the keys of its members.
  await home("", "stranger", [0, 0, 1, 1, 0, 0]);
  await home("", "recovery", [0, 0, 0, 0, 0, 0]);
  // An administrator's agent is told of the administrator's own account.
  await home("", platformAgent as CallerName, [1, 1, 0, 0, 1, 0]);
}

/** The parts of an account's page that not everybody sees, in the order it names them. */
const parts = ["member_contacts", "invitations", "api_keys", "former_members"] as const;
/** By who asks for the page of their own account or, for an administrator, of the owner's. */
const withheld = {
  "platform admin": [],
  owner: [parts[3]],
  manager: [parts[2], parts[3]],
  "member by Google": [parts[0], parts[1], parts[3]],
  viewer: parts,
  agent: parts,
  [platformAgent]: [parts[3]],
} as const;

export async function hubAccount(bench: Bench) {
  const { compare, at } = bench;
  const lists = ["memberships", "users", "invitations", "api_keys", "audit_events"] as const;
  const totals = [
    "membership_total",
    "user_total",
    "invitation_total",
    "pending_invitation_total",
    "api_key_total",
    "active_api_key_total",
  ] as const;
  // Their addresses are told to whoever reads an account they are of, here.
  const crowd = new Set<string>(Array.from({ length: herd.size }, (_, n) => herd.user(n)));
  const list = (read: Access, name: string) => read[name] as readonly Row[];
  /** `reached` holds the users whose address or contact methods the page tells, and `byKey` those who may be reached
   * through the keys alone. */
  const look = async (
    accountId: string,
    query: string,
    caller: keyof typeof withheld,
    [rows, counts, reached, byKey = []]: readonly [
      rows: string,
      counts: string,
      reached?: readonly string[],
      byKey?: readonly string[],
    ],
  ) => {
    const title = `who has access to ${accountId}${query.slice(0, 80)} by ${caller}`;
    const native = await discreet(bench, title, 200, at(`${access(accountId)}${query}`, caller as CallerName));
    if (native === null) return null;
    const read = native.json<Access>();
    const is = [lists.map((name) => list(read, name).length), totals.map((name) => String(read[name]))].join(" of ");
    compare.note(title, is === `${rows} of ${counts}` ? null : `has ${is}`);
    const left = list(read, "withheld").join();
    compare.note(title, left === withheld[caller].join() ? null : `says it leaves out ${left}`);
    compare.note(title, told(native.text) ? "tells what proves something" : null);
    if (reached === undefined) return read;
    const isTold = (row: Row) =>
      [row.primary_email, row.user_primary_email].some((email) => typeof email === "string") ||
      (Array.isArray(row.contact_methods) && row.contact_methods.length > 0);
    for (const name of ["users", "memberships", "api_keys"]) {
      const ids = new Set(
        list(read, name)
          .filter(isTold)
          .map((row) => String(row.user_id)),
      );
      const known = name === "api_keys" ? [...reached, ...byKey] : reached;
      const strangers = [...ids].filter((one) => !known.includes(one) && !crowd.has(one));
      compare.note(`${title}, its ${name}`, strangers.length === 0 ? null : `tell where ${strangers} are reached`);
      const missing = reached.filter((one) => name === "users" && !ids.has(one));
      compare.note(`${title}, its ${name}`, missing.length === 0 ? null : `do not tell where ${missing} are reached`);
    }
    return read;
  };
  // A former member, by each id they have. Whoever may not see them is told no more for asking.
  const former = (one: string) => `userId=${user.former}&membershipId=${one}&apiKeyId=${key["a former member's"]}`;
  const [owner, viewer] = [id("usr", 1), id("usr", 2)];
  const team = [owner, viewer, user.wren, user.odd];
  // The last number is by how many of those ids.
  for (const [caller, seen, known] of [
    ["platform admin", ["8,5,5,8,28", "8,5,5,3,8,7", [...team, user.former]], 3],
    ["owner", ["8,4,5,6,26", "8,4,5,3,6,5", team], 2],
    ["manager", ["8,4,5,0,19", "8,4,5,3,null,null", team], 2],
    ["member by Google", ["5,4,0,6,13", "5,4,null,null,6,5", []], 0],
    ["viewer", ["5,4,0,0,6", "5,4,null,null,null,null", [viewer]], 0],
    ["agent", ["5,4,0,0,6", "5,4,null,null,null,null", [owner]], 0],
  ] as const) {
    for (const query of [
      "",
      `?${former(member.former)}`,
      `?membershipId=${member.gone}&apiKeyId=${key["of a user without a row"]}`,
      `?userId=${user.wren}&membershipId=${member.first}&invitationId=${invitation.accepted}&apiKeyId=${key["Wren's"]}`,
      // Not of this account, so they are not shown with it.
      `?userId=${user.plain}&membershipId=${member.stranger}`,
      `?invitationId=${invitation["a stranger's"]}&apiKeyId=${key["a stranger's"]}`,
    ]) {
      const read = await look(accounts.owner, query, caller, seen);
      if (read === null) continue;
      const text = JSON.stringify(read);
      const names = [user.former, member.former, key["a former member's"]].filter((one) => text.includes(one));
      compare.note(`a former member by ${caller}`, names.length === known ? null : `is told by ${names.length} ids`);
    }
  }
  const administrator = id("usr", 9);
  // One of its users has a current membership and one that was revoked, and all of them are beyond the page. Asked
  // for by the second, they are not among the users for who may not see former members.
  const before = member["the platform's, revoked before another"];
  for (const [query, admins, agents] of [
    ["", "50,51,0,50,2", "50,51,0,50,1"],
    [`?${former(member["the platform's former"])}`, "51,52,0,50,5", "51,51,0,50,3"],
    [`?membershipId=${before}`, "51,52,0,50,2", "51,51,0,50,1"],
    [`?userId=${herd.user(54)}`, "52,52,0,50,2", "52,52,0,50,1"],
  ] as const) {
    const all = [administrator, ...(query.includes(user.former) ? [user.former] : [])];
    // The former member's key is on the first page of keys, although they are beyond the first page of users.
    await look(accounts.platform, query, "platform admin", [admins, "58,57,0,0,57,38", all, [user.former]]);
    await look(accounts.platform, query, platformAgent, [agents, "58,56,0,0,56,37", [administrator]]);
  }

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
    const read = await look(herd.account, query, "platform admin", [rows, all]);
    if (read === null || !query.startsWith(`?membershipId=${herd.member(54)}`)) continue;
    const [first] = list(read, "memberships");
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
      await discreet(bench, `who has access to ${name}, by ${caller}`, status, at(access(accountId), caller));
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
export async function hubCallers(bench: Bench) {
  const { at, fixture } = bench;
  const elsewhere: readonly string[] = ["stranger", "recovery", platformAgent];
  for (const [name, caller] of Object.entries(fixture.callers)) {
    const is = (allowed: boolean) => refusal(caller, "accounts.view") ?? (allowed ? 200 : 403);
    const isOwner = name.startsWith("owner") || name.startsWith("agent") || name === "platform admin";
    for (const method of ["GET", "HEAD"])
      for (const [path, status] of [
        [access(accounts.owner), is(!elsewhere.includes(name))],
        [link(id("usr", 1)), is(isOwner)],
      ] as const)
        await discreet(bench, `${method} ${path} by ${name}`, status, at(path, name as CallerName, { method }));
  }
}
