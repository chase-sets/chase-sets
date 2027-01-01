import { sameKept } from "./agent-call-logs";
import { call, expected, read, same, told } from "./agent-calls";
import { during, minted, throughMemberships, type Headers } from "./agent-operators";
import type { Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import type { Answer, Answers, Ask } from "./compare";
import { sides } from "./databases";
import { faceless } from "./identity-discreet";
import {
  account,
  herd,
  invented,
  invitation,
  key,
  listed,
  managingAgent,
  member,
  people,
  user,
} from "./identity-fixtures";

type Row = Readonly<Record<string, unknown>>;
type Page = Readonly<{ items: readonly Row[]; total: number; count: number }>;

const getAccount = "identity.get-account";
const listAccounts = "identity.list-accounts";
const listUsers = "identity.list-users";
const listKeys = "identity.list-api-keys";
const getKey = "identity.get-api-key";
const listInvitations = "identity.list-invitations";
const getInvitation = "identity.get-invitation";
const listMemberships = "identity.list-memberships";
const getMembership = "identity.get-membership";
const getHub = "identity.get-account-access-hub";
const getLink = "identity.get-user-account-link";
const address = (accountId: string) => `chase-sets://identity/${accountId}/account`;

const invalid = "Invalid MCP tool arguments.";
const internal = "Internal server error.";
const nobody = "An authenticated actor is required.";
/** All that somebody is told who asks for what is the operators'. */
const unavailable = "This MCP capability is not available to the authenticated actor.";

/** What only operators read, each with arguments that fit. */
const operators: Readonly<Record<string, Row>> = {
  [listAccounts]: { limit: 2 },
  [listUsers]: { limit: 2 },
  [listKeys]: { limit: 2 },
  [getKey]: { apiKeyId: key["Wren's"] },
  [listInvitations]: { limit: 2 },
  [getInvitation]: { invitationId: invitation.waiting },
  [listMemberships]: { limit: 2 },
  [getMembership]: { membershipId: member.first },
  [getHub]: { accountId: accounts.owner },
  [getLink]: { userId: id("usr", 1) },
};

/** Compares two answers without printing what they tell of somebody. */
const alike = ({ compare }: Bench, name: string, status: number, ask: Ask, options: object = {}) =>
  same(compare, name, status, ask, { told: (answer: Answer) => faceless(told(answer)), ...options });
const content = ({ native }: Answers) =>
  native.json<Readonly<{ result?: Readonly<{ structuredContent?: unknown }> }>>().result?.structuredContent;

/** Which agents were not granted to look at the account. They are told what would let them. */
const lacking: readonly string[] = [
  managingAgent,
  "agent of payouts only",
  "agent of the catalog only",
  "platform admin's agent of the catalog only",
  "agent that sells",
  "agent that sells for one whose email is not verified",
];

export async function everybody(bench: Bench) {
  for (const [name, { headers, may }] of Object.entries(bench.fixture.callers)) {
    const status = may === null || lacking.includes(name) ? 401 : 200;
    for (const [whose, accountId] of Object.entries(accounts)) {
      const its = `the account of ${whose} for ${name}`;
      const answers = await alike(bench, its, status, call(getAccount, { accountId }, headers));
      if (name === "owner" && accountId === accounts.owner) expected(bench, its, answers, null);
      await alike(bench, `${its}, by its address`, status, read(address(accountId), headers));
    }
    for (const [tool, given] of Object.entries(operators)) {
      const its = `${tool} for ${name}`;
      const answers = await alike(bench, its, may === null ? 401 : 200, call(tool, given, headers));
      expected(bench, its, answers, may === null ? nobody : unavailable);
    }
  }
  await sameKept(bench, "what was kept of every caller", 200);
}

/** What is told of an account that is named in another way than its own caller's. */
export async function own(bench: Bench) {
  const { headers } = bench.fixture.callers.owner;
  for (const given of [undefined, null, [], "a", {}, { accountId: 5 }, { accountId: accounts.owner, more: 1 }]) {
    const its = `an account given ${JSON.stringify(given)}`;
    const answers = await alike(bench, its, 200, call(getAccount, given, headers));
    const words = answers.native.json<Readonly<{ result?: Row }>>().result?.content as readonly Row[] | undefined;
    bench.compare.note(its, String(words?.[0]?.text).startsWith(invalid) ? null : "is taken as it is");
  }
  for (const accountId of [
    ` ${accounts.owner}\u00a0`,
    "",
    " ",
    id("usr", 1),
    accounts.owner.toLowerCase(),
    accounts.owner.toUpperCase(),
    "acc_",
    "nothing",
  ]) {
    await alike(bench, `the account ${JSON.stringify(accountId)}`, 200, call(getAccount, { accountId }, headers));
    const its = encodeURIComponent(accountId);
    await alike(bench, `the address of ${JSON.stringify(accountId)}`, 200, read(address(its), headers));
  }
  // An account by its stream alone, and one that is not there.
  for (const [caller, words] of [
    ["stranger", null],
    ["recovery", "Account not found."],
  ] as const satisfies readonly (readonly [CallerName, string | null])[]) {
    const asker = bench.fixture.callers[caller].headers;
    const its = `the account of the ${caller}`;
    const answers = await alike(bench, its, 200, call(getAccount, { accountId: accounts[caller] }, asker));
    expected(bench, its, answers, words);
  }
  await sameKept(bench, "what was kept of accounts", 15);
}

/** Whoever operates the platform, for as long as Identity says so, and what they are told of what they ask. */
export async function operating(bench: Bench) {
  await throughMemberships(bench, async (when, callers, operates) => {
    for (const [name, headers] of Object.entries(callers))
      for (const [tool, given] of Object.entries(operators)) {
        const its = `${tool} for the ${name} ${when}`;
        const words = operates && name !== "agent without operations" ? null : unavailable;
        expected(bench, its, await alike(bench, its, 200, call(tool, given, headers)), words);
      }
    if (when === during) await askedByOperators(bench, callers["platform admin"]!);
    // What the lists and the rest left was looked at already.
    await sameKept(bench, `what was kept of operators ${when}`, when === during ? 0 : 1);
  });
}

async function askedByOperators(bench: Bench, headers: Headers) {
  await lists(bench, headers);
  await ones(bench, headers);
  await hubs(bench, headers);
}

async function lists(bench: Bench, headers: Headers) {
  const all = listed + 2;
  const below = (name: string) => `${name} must be a non-negative integer.`;
  type Asked = readonly [given: Row, found: string | readonly [total: number, count: number]];
  /** `none` is how many a page of none has. */
  const everywhere = (total: number, none = 1): readonly Asked[] => [
    [{}, [total, 50]],
    [{ limit: 500 }, [total, Math.min(total, 500)]],
    [{ limit: 501 }, [total, Math.min(total, 500)]],
    [{ limit: 1e300, offset: 0 }, [total, Math.min(total, 500)]],
    [{ limit: 3, offset: 2 }, [total, 3]],
    [{ limit: 0 }, [total, none]],
    [{ offset: 99_999 }, [total, 0]],
    [{ search: "", status: "" }, [total, 50]],
    [{ search: "a\u0000b" }, internal],
    [{ status: "a\u0000b" }, internal],
    [{ status: "nothing" }, [0, 0]],
    [{ search: "%27 nothing; --" }, [0, 0]],
  ];
  const negative: readonly Asked[] = [
    [{ limit: -1 }, below("limit")],
    [{ limit: -1, offset: -1 }, below("limit")],
    [{ offset: -1 }, below("offset")],
  ];
  const least = (total: number): readonly Asked[] => [
    [{ limit: -1 }, [total, 1]],
    [{ limit: 1, offset: -1 }, [total, 1]],
  ];
  for (const [tool, asked] of [
    [
      listAccounts,
      [
        ...everywhere(all),
        ...negative,
        [{ search: " \ufeff" }, [all, 50]],
        [{ search: " 50% " }, [1, 1]],
        [{ search: "shelf", status: " active\u00a0", limit: 1 }, [45, 1]],
        [{ status: "suspended" }, [6, 6]],
        [{ search: "\u00e9clair" }, [1, 1]],
      ],
    ],
    [
      listUsers,
      [
        ...everywhere(people),
        ...least(people),
        [{ search: "wren" }, [1, 1]],
        [{ search: " wren" }, null],
        [{ search: "wren", status: "active" }, [0, 0]],
        [{ search: "\\" }, [1, 1]],
        [{ status: " active" }, [0, 0]],
      ],
    ],
    [
      listKeys,
      [
        ...everywhere(10 + herd.size, 50),
        ...least(10 + herd.size),
        [{ search: "KEY_PARITY" }, [10, 10]],
        [{ search: "juniper", status: "active" }, null],
        [{ search: "5e5e" }, [0, 0]],
        [{ status: "revoked" }, [20, 20]],
        [{ status: "revoked " }, [0, 0]],
      ],
    ],
    [
      listInvitations,
      [
        ...everywhere(62),
        ...negative,
        [{ search: " wren " }, [1, 1]],
        [{ search: "what-proves" }, [0, 0]],
        [{ status: " pending" }, [33, 33]],
      ],
    ],
    [
      listMemberships,
      [
        ...everywhere(123),
        ...negative,
        [{ search: " wren " }, [1, 1]],
        [{ search: "quill" }, [9, 9]],
        [{ status: "revoked " }, [5, 5]],
      ],
    ],
  ] as const satisfies readonly (readonly [string, readonly (Asked | readonly [Row, null])[]])[]) {
    for (const [given, found] of asked) {
      const its = `${tool} given ${JSON.stringify(given)}`;
      const answers = await alike(bench, its, 200, call(tool, given, headers));
      expected(bench, its, answers, typeof found === "string" ? found : null);
      if (typeof found === "string" || found === null) continue;
      const { items, total, count } = content(answers) as Page;
      const is = [total, count, items.length].join();
      bench.compare.note(its, is === [...found, found[1]].join() ? null : `are ${is}`);
    }
    for (const given of [null, [], { limit: "3" }, { limit: 1.5 }, { offset: null }, { search: 5 }, { more: 1 }])
      await alike(bench, `${tool} given ${JSON.stringify(given)}`, 200, call(tool, given, headers));
    await sameKept(bench, `what was kept of ${tool}`, 20);
  }
}

async function ones(bench: Bench, headers: Headers) {
  const missing = { apiKeyId: "API key", invitationId: "Invitation", membershipId: "Membership" } as const;
  for (const [tool, name, kind, there, gone] of [
    [
      getKey,
      "apiKeyId",
      "key",
      [key["made anew since"], key.revoked, key["of a user without a row"], key["a stranger's"]],
      [key.nobody, "key_parity01"],
    ],
    [
      getInvitation,
      "invitationId",
      "ivt",
      [
        invitation.waiting,
        invitation["ahead of its row"],
        invitation.accepted,
        invitation["a stream alone"],
        invitation["a row alone"],
        invitation["a stranger's stream alone"],
        invitation["a row beside a stream that says less"],
      ],
      [invitation["without an address"], invitation["never begun"], invitation.nobody],
    ],
    [
      getMembership,
      "membershipId",
      "mbr",
      [member.first, member.wren, member.gone, member.former, member.stranger, member.platform, id("mbr", 62)],
      [id("mbr", 3), member.nobody],
    ],
  ] as const) {
    const ask = async (given: string, words: string | null) => {
      const its = `${tool} of ${JSON.stringify(given)}`;
      const answers = await alike(bench, its, 200, call(tool, { [name]: given }, headers));
      expected(bench, its, answers, words);
      for (const proof of [invented.proof, invented.verifier])
        bench.compare.note(its, answers.native.text.includes(proof) ? "tells what proves it" : null);
    };
    for (const one of there) await ask(one, null);
    await ask(` ${there[0]}\u00a0`, null);
    for (const one of [...gone, `${kind}_`]) await ask(one, `${missing[name]} not found.`);
    await ask(`${kind}_a\u0000b`, internal);
    const odd = `${name} must start with ${kind}_.`;
    for (const one of ["", " ", "nothing", accounts.owner, there[0].toUpperCase()]) await ask(one, odd);
    await alike(bench, `${tool} of nothing`, 200, call(tool, {}, headers));
    await sameKept(bench, `what was kept of ${tool}`, 10);
  }
  const unreadable = "an invitation nobody can read";
  await alike(bench, unreadable, 200, call(getInvitation, { invitationId: invitation.unreadable }, headers));
}

async function hubs(bench: Bench, headers: Headers) {
  const odd = "accountId must start with acc_.";
  for (const [given, words] of [
    [{ accountId: accounts.owner }, null],
    [{ accountId: ` ${accounts.owner} ` }, null],
    [{ accountId: accounts.owner, userId: user.former }, null],
    [{ accountId: accounts.owner, membershipId: member.former, apiKeyId: key["a former member's"] }, null],
    [{ accountId: accounts.platform }, null],
    [{ accountId: herd.account }, null],
    [{ accountId: herd.account, userId: herd.user(54) }, null],
    [{ accountId: herd.account, userId: `\n${herd.user(54)}`, membershipId: herd.member(53) }, null],
    [{ accountId: herd.account, invitationId: herd.invitation(53), apiKeyId: herd.key(54) }, null],
    [{ accountId: herd.account, userId: "", membershipId: " ", invitationId: "nothing", apiKeyId: "%" }, null],
    [{ accountId: herd.account, userId: "x".repeat(129), apiKeyId: "x".repeat(128) }, null],
    [{ accountId: herd.account, apiKeyId: "a\u0000b" }, internal],
    [{ accountId: accounts.stranger }, "Account not found."],
    [{ accountId: account.nobody }, "Account not found."],
    [{ accountId: "" }, odd],
    [{ accountId: id("usr", 1) }, odd],
  ] as const) {
    const its = `who has access given ${JSON.stringify(given).slice(0, 120)}`;
    const answers = await alike(bench, its, 200, call(getHub, given, headers));
    expected(bench, its, answers, words);
    for (const proof of [invented.proof, invented.verifier])
      bench.compare.note(its, answers.native.text.includes(proof) ? "tells what proves something" : null);
  }
  for (const [userId, accountId, words] of [
    [id("usr", 1), accounts.stranger, null],
    [` ${id("usr", 98)} `, accounts.owner, null],
    [id("usr", 3), null, null],
    [user.nobody, null, null],
    ["usr_", null, null],
    ["usr_\u0000", undefined, internal],
    ["", undefined, "userId must start with usr_."],
    ["nothing", undefined, "userId must start with usr_."],
  ] as const) {
    const its = `the account of ${JSON.stringify(userId)}`;
    const answers = await alike(bench, its, 200, call(getLink, { userId }, headers));
    expected(bench, its, answers, words);
    const is = (content(answers) as Row | undefined)?.account_id;
    bench.compare.note(its, is === accountId ? null : "is another");
  }
  await alike(bench, "the account of nobody", 200, call(getLink, {}, headers));
  await sameKept(bench, "what was kept of who has access", 20);
}

/** What the host needs, and what is left to the TypeScript API. */
export async function settings(bench: Bench) {
  const { fixture, restart } = bench;
  const { headers } = fixture.callers.owner;
  const relay = { relayed: true };
  const its = { accountId: accounts.owner };
  for (const [name, ask] of [
    ["an invitation that is sent", call("identity.create-and-send-invitation", its, headers)],
    ["an invitation sent again", call("identity.resend-and-send-invitation", its, headers)],
    ["a tool of another context", call("checkout.get-cart", its, headers)],
  ] as const)
    await alike(bench, name, 200, ask, relay);
  for (const [name, setting, isLeft] of [
    ["without Identity", { PLATFORM_API_NATIVE_CONTEXTS: "agent-tools" }, () => true],
    [
      "with accounts left",
      { PLATFORM_API_NATIVE_EXCEPT: "GET /api/identity/accounts/{id}" },
      (what: string) => what !== "the users",
    ],
  ] as const) {
    await restart(setting);
    for (const [what, ask] of [
      ["an account", call(getAccount, its, headers)],
      ["its address", read(address(accounts.owner), headers)],
      ["the users", call(listUsers, {}, headers)],
    ] as const)
      await alike(bench, `${what} ${name}`, 200, ask, isLeft(what) ? relay : {});
  }
  await restart();
  await alike(bench, "an account again", 200, call(getAccount, its, headers));
  await sameKept(bench, "what was kept under every setting", 6);
}

/** Where the account cannot be read, the caller is told no more than that. */
export async function failures(bench: Bench) {
  const { databases, fixture } = bench;
  const { headers } = fixture.callers.owner;
  const table = "identity_accounts";
  const move = async (from: string, to: string) => {
    for (const side of sides) await databases.on(side, "identity").query(`ALTER TABLE ${from} RENAME TO ${to}`);
  };
  await move(table, `${table}_away`);
  for (const [name, ask] of [
    ["an account that fails", call(getAccount, { accountId: accounts.owner }, headers)],
    ["an address that fails", read(address(accounts.owner), headers)],
  ] as const)
    expected(bench, name, await alike(bench, name, 200, ask), internal);
  await move(`${table}_away`, table);
  await sameKept(bench, "what was kept of failures", 2);
}

/** No log says who somebody is, how they are reached or what proves something. */
export async function logs({ compare, fixture, hosts }: Bench) {
  for (const [name, text] of [
    ["the logs", hosts.logs()],
    ["what was exported", hosts.exported()],
  ] as const)
    for (const one of [...fixture.secrets, ...minted])
      compare.note(name, text.includes(one) ? "holds what it must not" : null);
}
