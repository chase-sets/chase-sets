import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import { keysOf, sameKept, throwAway } from "./agent-call-logs";
import { call, expected, nobody, same, told, unavailable, wrong } from "./agent-calls";
import { forget, sameKeys } from "./agent-kept-keys";
import { during, minted, throughMemberships } from "./agent-operators";
import { atOnce, type Bench } from "./bench";
import { accounts, id } from "./callers";
import { strike } from "./collections-failures";
import type { Answer, Answers, Ask, Door } from "./compare";
import { sides, type Side } from "./databases";
import { committing, events, inserted } from "./identity-attempts";
import { entry, holds, opened } from "./identity-closure";
import { strangers } from "./identity-commands";
import { faceless } from "./identity-discreet";
import { account, invented, invitation, key, member, tell, user } from "./identity-fixtures";
import { relied, without } from "./identity-memberships";
import { chained } from "./pricing-configuration";
import { context, happened, off, on, type Step } from "./user-history";

type Row = Readonly<Record<string, unknown>>;
type Headers = Readonly<Record<string, string>>;
type Given = Row | ((side: Side) => Row);
/** Which version and status come of a change, and how many events it stores. */
type Done = Readonly<{ version: number; status: string; stored?: number }>;

const rename = "identity.update-account-profile";
const suspend = "identity.suspend-account";
const reactivate = "identity.reactivate-account";
const close = "identity.close-account";
const assign = "identity.assign-account-badge";
const remove = "identity.remove-account-badge";
const renameUser = "identity.update-user-profile";
const reach = "identity.add-user-contact-method";
const prove = "identity.verify-user-contact-method";
const letIn = "identity.enable-user-auth-method";
const letInNoMore = "identity.disable-user-auth-method";
const suspendUser = "identity.suspend-user";
const reactivateUser = "identity.reactivate-user";
const invite = "identity.create-invitation";
const inviteAgain = "identity.resend-invitation";
const cancel = "identity.cancel-invitation";
const decline = "identity.decline-invitation";
const changeRole = "identity.change-membership-role";
const revoke = "identity.revoke-membership";
const reinstate = "identity.reinstate-membership";
const revokeKey = "identity.revoke-api-key";

/** What an operator agrees to, in the words of each. */
const sentences = {
  [rename]: "Update Account Profile.",
  [suspend]: "Suspend Account.",
  [reactivate]: "Reactivate Account.",
  [close]: "Close Account.",
  [assign]: "Assign Account Badge.",
  [remove]: "Remove Account Badge.",
  [renameUser]: "Update User Profile.",
  [reach]: "Add User Contact Method.",
  [prove]: "Verify User Contact Method.",
  [letIn]: "Enable User Auth Method.",
  [letInNoMore]: "Disable User Auth Method.",
  [suspendUser]: "Suspend User.",
  [reactivateUser]: "Reactivate User.",
  [invite]: "Create Invitation.",
  [inviteAgain]: "Resend Invitation.",
  [cancel]: "Cancel Invitation.",
  [decline]: "Decline Invitation.",
  [changeRole]: "Change Membership Role.",
  [revoke]: "Revoke Membership.",
  [reinstate]: "Reinstate Membership.",
  [revokeKey]: "Revoke API Key.",
} as const;
type Change = keyof typeof sentences;

const [shop, ilse, email, phone] = strangers;
const doors = ["front", "back"] as const satisfies readonly Door[];
const internal = "Internal server error.";
const unknown =
  "The outcome of the call with this idempotency key is unknown. Look up whether it took effect. The key will not run it again.";
const inProgress = "A matching MCP tool call is already in progress. Retry later.";
const why = { reason: "policy-violation", reference: null };
const later = "2027-06-30T00:00:00.000Z";

/** Each with arguments that fit, about nobody and nothing. */
const ofNobody: Readonly<Record<Change, Row>> = {
  [rename]: { accountId: account.nobody, name: shop, displayName: shop },
  [suspend]: { accountId: account.nobody, ...why },
  [reactivate]: { accountId: account.nobody, reason: "issue-resolved", reference: null },
  [close]: { accountId: account.nobody, ...why },
  [assign]: { accountId: account.nobody, badgeKey: "trusted-seller" },
  [remove]: { accountId: account.nobody, badgeKey: "trusted-seller" },
  [renameUser]: { userId: user.nobody, displayName: ilse, givenName: "Ilse", familyName: "Marrowby" },
  [reach]: { userId: user.nobody, contactMethodType: "phone", value: "5550100190" },
  [prove]: { userId: user.nobody, contactMethodId: id("ctm", 9) },
  [letIn]: { userId: user.nobody, authMethod: "passkey" },
  [letInNoMore]: { userId: user.nobody, authMethod: "passkey" },
  [suspendUser]: { userId: user.nobody },
  [reactivateUser]: { userId: user.nobody },
  [invite]: { accountId: account.nobody, email, roleKey: "viewer" },
  [inviteAgain]: { invitationId: invitation.nobody, expiresAt: later },
  [cancel]: { invitationId: invitation.nobody },
  [decline]: { invitationId: invitation.nobody },
  [changeRole]: { membershipId: member.nobody, roleKey: "viewer" },
  [revoke]: { membershipId: member.nobody },
  [reinstate]: { membershipId: member.nobody },
  [revokeKey]: { apiKeyId: key.nobody },
};
const changes = Object.keys(ofNobody) as readonly Change[];

let asked = 0;
/** The owner operates the platform from the first phase on, by what the stream of their membership says. */
const operator = ({ fixture }: Bench) => fixture.callers.owner.headers;
/** One change under a key of its own, whose arguments may be others on each side. */
const asks = (tool: Change, given: Given, headers: Headers) => {
  const own = { idempotencyKey: `changed ${(asked += 1)}`, confirmed: true, confirmationText: sentences[tool] };
  return (side: Side): Ask => call(tool, { ...own, ...(typeof given === "function" ? given(side) : given) }, headers);
};
/** Compares two answers without printing what they tell of somebody. */
const alike = ({ compare }: Bench, name: string, status: number, ask: (side: Side) => Ask, door: Door = "front") =>
  same(compare, name, status, ask, { told: (answer: Answer) => faceless(told(answer)), door });
const content = (answer: Answer) =>
  answer.json<Readonly<{ result?: Readonly<{ structuredContent?: Row }> }>>().result?.structuredContent;
const found = ({ compare }: Bench, name: string, is: unknown, wanted: unknown) =>
  compare.note(name, is === wanted ? null : `is ${String(is)}, not ${String(wanted)}`);

/**
 * Asks for a change, and again at the other host. `wanted` is what comes of it, the words it is refused in, or null
 * for a refusal in whatever words both have. The second answer is the first, and nothing more is stored.
 */
async function change(bench: Bench, name: string, tool: Change, given: Given, wanted: Done | string | null) {
  const door = doors[asked % 2]!;
  const ask = asks(tool, given, operator(bench));
  const before = await events(bench);
  const answers = await alike(bench, name, 200, ask, door);
  const stored = (await events(bench)) - before;
  if (wanted === null) bench.compare.note(name, wrong(answers) === null ? "is not refused" : null);
  else expected(bench, name, answers, typeof wanted === "string" ? wanted : null);
  if (wanted === null || typeof wanted === "string") {
    found(bench, `${name}: its events`, stored, 0);
    if (wrong(answers)?.startsWith(internal)) bench.compare.note(name, "failed");
  } else {
    const { version, status } = content(answers.native) ?? {};
    found(bench, name, `${String(version)} ${String(status)}`, `${wanted.version} ${wanted.status}`);
    found(bench, `${name}: its events`, stored, wanted.stored ?? 1);
  }
  const again = await alike(bench, `${name}, again`, 200, ask, door === "front" ? "back" : "front");
  found(bench, `${name}, again: its words`, wrong(again), wrong(answers));
  found(bench, `${name}, again: its events`, (await events(bench)) - before, stored);
  return answers;
}

const active = (version: number, stored = 1): Done => ({ version, status: "active", stored });

async function founded({ databases }: Bench, n: number) {
  const accountId = id("acc", n);
  for (const side of sides)
    await tell(databases.on(side, "identity"), "account", accountId, [
      ["created", { accountId, name: shop, accountType: "personal", displayName: shop }],
    ]);
  return accountId;
}

const born = (n: number, contactMethodId: string = id("ctm", n)): Step => [
  "created",
  {
    userId: id("usr", n),
    displayName: ilse,
    givenName: "",
    familyName: "",
    primaryEmail: `agents-${n}@example.test`,
    primaryContactMethod: {
      contactMethodId,
      type: "email",
      value: `agents-${n}@example.test`,
      verifiedAt: "2026-12-01T00:00:00.000Z",
    },
  },
];

async function granted({ databases }: Bench, n: number, roleKey: string, accountId: string, person = n) {
  const membershipId = id("mbr", n);
  for (const side of sides)
    await createPostgresEventStore({ pool: databases.on(side, "identity") }).appendToStream({
      streamId: `identity.membership-${membershipId}`,
      expectedVersion: "any",
      context: context(id("usr", 9)),
      events: [
        {
          eventType: "identity.membership.granted",
          payload: { membershipId, userId: id("usr", person), accountId, roleKey },
        },
      ],
    });
  return membershipId;
}

/** Whoever does not operate the platform is told nothing of what these do. */
export async function everybody(bench: Bench) {
  const before = await events(bench);
  for (const [name, { headers, may }] of Object.entries(bench.fixture.callers))
    for (const tool of changes) {
      const its = `${tool} for ${name}`;
      const answers = await alike(bench, its, may === null ? 401 : 200, asks(tool, ofNobody[tool], headers));
      expected(bench, its, answers, may === null ? nobody : unavailable);
    }
  found(bench, "the events of who may not", await events(bench), before);
  const none = await bench.databases.control().query(`SELECT FROM ${keysOf("native")}`);
  found(bench, "the keys of who may not", none.rows.length, 0);
  await sameKept(bench, "what was kept of every caller", 200);
  await granted(bench, 1, "platform-admin", accounts.owner);
}

/** What is refused before anything is looked for, and what is not there. */
export async function misfits(bench: Bench) {
  const invalid = "Invalid MCP tool arguments.";
  for (const tool of changes) {
    const fits = ofNobody[tool];
    for (const [name, given] of [
      ["more than it takes", { ...fits, more: 1 }],
      ["nothing but its key", {}],
      ...Object.keys(fits).map((left) => [`no ${left}`, { ...fits, [left]: undefined }] as const),
      ...Object.keys(fits).map((left) => [`a number for its ${left}`, { ...fits, [left]: 5 }] as const),
    ] as const) {
      const its = `${tool} given ${name}`;
      const answers = await alike(bench, its, 200, asks(tool, given, operator(bench)));
      found(bench, its, wrong(answers)?.startsWith(invalid), true);
    }
    await change(bench, `${tool} of nobody`, tool, fits, null);
    const [name, one] = Object.entries(fits)[0] as [string, string];
    const kind = one.slice(0, 3);
    for (const odd of ["", " ", "nothing", id(kind === "usr" ? "acc" : "usr", 1), one.toUpperCase()]) {
      const its = `${tool} of ${JSON.stringify(odd)}`;
      await change(bench, its, tool, { ...fits, [name]: odd }, `${name} must start with ${kind}_.`);
    }
  }
  await sameKept(bench, "what was kept of misfits", 300);
  await sameKeys(bench, "the keys of misfits", 100);
}

export async function housed(bench: Bench) {
  const made = await founded(bench, 400);
  const names = (name: string, displayName: string) => ({ accountId: made, name, displayName });
  await change(bench, "an account that is named", rename, names(` ${shop}\u00a0`, "Two"), active(2));
  await change(bench, "an account that is named the same", rename, names(shop, "Two"), active(3));
  await change(bench, "an account without a name", rename, names(" ", "Two"), "name is required.");
  await change(bench, "an account without a name to show", rename, names(shop, "\ufeff"), "displayName is required.");
  await change(bench, "an account whose name turns the text", rename, names(shop, "a\u202eb"), null);
  await change(bench, "an account whose name is a link", rename, names("http://example.test", "Two"), active(4));
  const over = { ...names(shop, "Two"), accountId: account.closed };
  await change(bench, "a closed account that is named", rename, over, null);

  const it = { accountId: ` ${made}\n` };
  const reference = { kind: "support-request", supportRequestId: id("sup", 7) };
  const back = { ...it, reason: "issue-resolved", reference: null };
  await change(bench, "an active account given back", reactivate, back, null);
  for (const [name, odd] of [
    ["another kind", { ...reference, kind: "case" }],
    ["more than it takes", { ...reference, note: 1 }],
    ["an odd id", { ...reference, supportRequestId: "sup_1" }],
    ["nothing", {}],
  ] as const)
    await change(bench, `suspended with a reference of ${name}`, suspend, { ...it, ...why, reference: odd }, null);
  const suspended = { version: 5, status: "suspended" };
  await change(bench, "suspended", suspend, { ...it, ...why, reference }, suspended);
  await change(bench, "suspended again", suspend, { ...it, ...why }, null);
  await change(bench, "given back", reactivate, { ...back, reference }, active(6));

  const badge = (badgeKey: string, accountId = made) => ({ accountId, badgeKey });
  await change(bench, "a badge that is not there, removed", remove, badge("trusted-seller"), active(6, 0));
  await change(bench, "a badge", assign, badge("trusted-seller"), active(7));
  await change(bench, "a badge they have", assign, badge("trusted-seller"), active(7, 0));
  await change(bench, "a badge, removed", remove, badge("trusted-seller"), active(8));
  for (const badgeKey of ["manual-payout-review", "founding-account"])
    for (const tool of [assign, remove] as const)
      for (const of of [made, account.closed, account.nobody])
        await change(bench, `${tool} ${badgeKey} of ${of}`, tool, badge(badgeKey, of), null);
  await change(bench, "a badge of a closed account", assign, badge("trusted-seller", account.closed), null);
  await sameKept(bench, "what was kept of accounts", 40);
  await sameKeys(bench, "the keys of accounts", 20);
}

/** An account is closed once its wallet is empty, or for a reason of enforcement, and with it what rests on it. */
export async function closed(bench: Bench) {
  const [empty, full, relying] = [await founded(bench, 410), await founded(bench, 411), await founded(bench, 412)];
  const ended = { version: 2, status: "closed" };
  const wished = { reason: "seller-requested", reference: null };
  await holds(bench, full, [opened, entry(1, "credit", "7.50")]);
  await change(bench, "closed as its seller asked", close, { accountId: empty, ...wished }, ended);
  await change(bench, "closed once more", close, { accountId: empty, ...why }, null);
  const its = "closed over what is in its wallet";
  const left = await change(bench, its, close, { accountId: full, ...wished }, null);
  found(bench, its, wrong(left)?.includes("$7.50"), true);
  await change(bench, "closed for enforcement", close, { accountId: full, ...why }, ended);

  await relied(bench, `account/${relying}`);
  const risk = { accountId: relying, reason: "payment-risk", reference: null };
  await without(bench, "event_configuration_guard_history", () =>
    change(bench, "closed while Marketplace cannot be asked", close, risk, null),
  );
  await change(bench, "closed once Marketplace can be asked", close, risk, ended);
  await sameKept(bench, "what was kept of closed accounts", 10);
  await sameKeys(bench, "the keys of closed accounts", 5);
}

export async function peopled(bench: Bench) {
  const { databases } = bench;
  const [one, other, first] = [id("usr", 600), id("usr", 601), id("usr", 602)];
  await happened(bench, one, [born(600)]);
  await happened(bench, other, [born(601)]);
  await happened(bench, first, [born(602, `${first}-primary-email`)]);
  await bench.sync();
  const names = { userId: one, displayName: ` ${ilse} `, givenName: "Ilse", familyName: "Marrowby" };
  await change(bench, "somebody who is named", renameUser, names, active(2));
  for (const left of ["displayName", "givenName", "familyName"])
    await change(bench, `somebody without ${left}`, renameUser, { ...names, [left]: " " }, `${left} is required.`);
  const linked = { ...names, displayName: "http://example.test" };
  await change(bench, "somebody whose name is a link", renameUser, linked, active(3));

  const at = (contactMethodType: string, value: string) => ({ userId: one, contactMethodType, value });
  await change(bench, "reached at nothing", reach, at("email", " "), "value is required.");
  await change(bench, "reached at another's address", reach, at("email", " AGENTS-601@example.test"), null);
  await change(bench, "reached by phone", reach, at("phone", `(${phone.slice(0, 3)}) ${phone.slice(3)}`), active(4));
  await change(bench, "reached by the same phone", reach, at("phone", `+1${phone}`), null);
  const added: Partial<Record<Side, string>> = {};
  for (const side of sides) {
    const { rows } = await databases.on(side, "identity").query<{ contact: string }>(
      `SELECT payload->>'contactMethodId' AS contact FROM event_store_events
        WHERE stream_id = $1 AND event_type = 'identity.user.contact-method-added'`,
      [`identity.user-${one}`],
    );
    added[side] = rows[0]?.contact;
  }
  const contact = (side: Side) => ({ userId: one, contactMethodId: added[side] });
  await change(bench, "a phone that is proved", prove, contact, active(5));
  await change(bench, "a phone that is proved again", prove, contact, active(6));
  const theirs = { userId: one, contactMethodId: id("ctm", 601) };
  await change(bench, "another's address that is proved", prove, theirs, null);
  for (const [name, contactMethodId] of [
    ["the address somebody else registered with", `${other}-primary-email`],
    ["a phone as if it were registered", `${one}-primary-phone`],
    ["a person as a contact", one],
    ["a contact of spaces", " "],
  ] as const)
    await change(bench, `${name}, proved`, prove, { userId: one, contactMethodId }, null);
  const registered = { userId: first, contactMethodId: ` ${first}-primary-email` };
  await change(bench, "the address somebody registered with, proved", prove, registered, active(2));
  await change(bench, "the address somebody registered with, proved again", prove, registered, active(3));
  await forget(bench);

  const way = (authMethod: string, userId = one) => ({ userId, authMethod });
  await change(bench, "a way they have not, dropped", letInNoMore, way("passkey"), active(8, 2));
  await change(bench, "a way", letIn, way("passkey"), active(9));
  await change(bench, "a way they have", letIn, way("passkey"), active(9, 0));
  await change(bench, "a way, dropped", letInNoMore, way("passkey"), active(10));
  await change(bench, "a way, dropped again", letInNoMore, way("passkey"), active(10, 0));

  await change(bench, "an active person given back", reactivateUser, { userId: one }, null);
  await change(bench, "suspended", suspendUser, { userId: one }, { version: 11, status: "suspended" });
  await change(bench, "suspended again", suspendUser, { userId: one }, null);
  await change(bench, "given back", reactivateUser, { userId: one }, active(12));

  // Whoever operates the platform keeps a way to sign in.
  const boss = id("usr", 602);
  await happened(bench, boss, [born(602)]);
  await granted(bench, 602, "platform-admin", accounts.platform);
  await bench.sync();
  const last = "Nothing was changed: this is the only way left to sign in to this account.";
  await change(bench, "the last way of an operator", letInNoMore, way("magic-link", boss), last);
  await happened(bench, boss, [on("password"), ["password-credential-attached", { credentialId: id("pwd", 9) }]]);
  await change(bench, "a way of an operator beside another", letInNoMore, way("magic-link", boss), active(5, 2));
  await change(bench, "the way that is left", letInNoMore, way("password", boss), last);
  await happened(bench, one, [on("sms-code"), off("sms-code")]);
  await change(bench, "a way they switched off themselves", letInNoMore, way("sms-code"), active(16, 2));
  await sameKept(bench, "what was kept of people", 40);
  await sameKeys(bench, "the keys of people", 12);
}

export async function invited(bench: Bench) {
  const { compare } = bench;
  const headers = operator(bench);
  const made = await founded(bench, 420);
  const good = { accountId: made, email: ` ${email.toUpperCase()}\u00a0`, roleKey: "viewer" };
  const pending = (version: number): Done => ({ version, status: "pending" });
  await change(bench, "an invitation to nowhere", invite, { ...good, accountId: account.nobody }, "Account not found.");
  await change(bench, "an invitation of nobody", invite, { ...good, email: " " }, "email is required.");
  const waiting: ((side: Side) => Row)[] = [];
  for (const roleKey of ["viewer", "owner", "manager"]) {
    const answers = await change(bench, `an invitation as ${roleKey}`, invite, { ...good, roleKey }, pending(1));
    waiting.push((side) => ({ invitationId: content(answers[side])?.id }));
  }
  const [one, two, three] = waiting as [(side: Side) => Row, (side: Side) => Row, (side: Side) => Row];
  const until = (expiresAt: string) => (side: Side) => ({ ...one(side), expiresAt });
  const noTime = "expiresAt must be a valid timestamp.";
  for (const odd of ["soon", "2027", "2027-02-30T00:00:00Z"])
    await change(bench, `sent again until ${odd}`, inviteAgain, until(odd), noTime);
  await change(bench, "sent again until nothing", inviteAgain, until(" "), "expiresAt is required.");
  // The TypeScript API takes these as in UTC, so only one side is asked.
  await sameKept(bench, "what was kept of ends", 18);
  for (const odd of ["2027-06-30T12:00:00", "2027-06-30"]) {
    const native = await compare.alone(`${odd} for an end`, "native", asks(inviteAgain, until(odd), headers)("native"));
    expected(bench, `${odd} for an end`, { native, typescript: native }, noTime);
  }
  await throwAway(bench);
  await change(bench, "sent again", inviteAgain, until(later), pending(2));
  await change(bench, "sent again in another zone", inviteAgain, until(" 2027-06-30T02:00:00+02:00 "), pending(3));
  await change(bench, "cancelled", cancel, one, { version: 4, status: "cancelled" });
  await change(bench, "declined", decline, two, { version: 2, status: "declined" });
  await bench.sync();
  await change(bench, "declined once it was applied", decline, three, { version: 2, status: "declined" });
  const over = "Only pending invitations can change.";
  for (const [name, of] of [
    ["that was cancelled", one],
    ["that was declined", two],
    ["that was accepted", () => ({ invitationId: invitation.accepted })],
  ] as const)
    for (const tool of [inviteAgain, cancel, decline] as const) {
      const given = (side: Side) => ({ ...of(side), ...(tool === inviteAgain ? { expiresAt: "soon" } : {}) });
      await change(bench, `${tool} of one ${name}`, tool, given, over);
    }
  const [never, unsent] = [invitation["never begun"], invitation["without an address"]];
  await change(bench, "cancelled: never begun", cancel, { invitationId: never }, "Invitation not found.");
  await change(bench, "cancelled: no address", cancel, { invitationId: unsent }, { version: 2, status: "cancelled" });
  await change(bench, "cancelled: a row alone", cancel, { invitationId: invitation["a row alone"] }, null);
  await forget(bench);
  await sameKept(bench, "what was kept of invitations", 20);
}

export async function belonging(bench: Bench) {
  const house = await founded(bench, 430);
  const [boss, second] = [await granted(bench, 610, "owner", house), await granted(bench, 611, "owner", house)];
  const helper = await granted(bench, 612, "viewer", house);
  const staff = await granted(bench, 613, "platform-admin", house);
  await change(bench, "a member who is not applied yet", revoke, { membershipId: boss }, "Membership not found.");
  await bench.sync();
  const role = (membershipId: string, roleKey: string) => ({ membershipId, roleKey });
  const people = "Platform-admin membership changes require human presence.";
  await change(bench, "an operator's role", changeRole, role(staff, "viewer"), people);
  await change(bench, "an operator's end", revoke, { membershipId: staff }, people);
  await change(bench, "an operator, back", reinstate, { membershipId: staff }, people);

  await change(bench, "another role", changeRole, role(helper, "manager"), active(2));
  await change(bench, "the role they have", changeRole, role(helper, "manager"), "Membership already uses that role.");
  const isThere = "Only revoked memberships can be reinstated.";
  await change(bench, "an active member, back", reinstate, { membershipId: helper }, isThere);
  await change(bench, "a member's end", revoke, { membershipId: helper }, { version: 3, status: "revoked" });
  const gone = "Only active memberships can be revoked.";
  await change(bench, "a member's end, again", revoke, { membershipId: helper }, gone);
  await change(bench, "another role of who is gone", changeRole, role(helper, "viewer"), null);
  await change(bench, "a member, back", reinstate, { membershipId: helper }, active(4));

  const last = "Cannot remove the last owner.";
  // The rows do not say yet what became of the members.
  await change(bench, "an owner's end at once", revoke, { membershipId: second }, "INDETERMINATE");
  await bench.sync();
  await change(bench, "an owner's end", revoke, { membershipId: second }, { version: 2, status: "revoked" });
  await bench.sync();
  await change(bench, "the last owner's end", revoke, { membershipId: boss }, last);
  await change(bench, "another role of the last owner", changeRole, role(boss, "viewer"), last);
  await change(bench, "an owner, back", reinstate, { membershipId: second }, active(3));
  await bench.sync();
  await relied(bench, `membership/${second}`);
  const less = role(second, "viewer");
  await without(bench, "event_configuration_guard_history", () =>
    change(bench, "a member others rely on, while they cannot be asked", changeRole, less, null),
  );
  await change(bench, "a member others rely on", changeRole, less, active(4));
  await bench.sync();
  // An account that is closed needs no owner.
  await change(bench, "their account, closed", close, { accountId: house, ...why }, { version: 2, status: "closed" });
  await change(bench, "its last owner's end", revoke, { membershipId: boss }, { version: 2, status: "revoked" });
  await bench.sync();
  await sameKept(bench, "what was kept of members", 40);
  await sameKeys(bench, "the keys of members", 20);
}

/** What proves a key goes with it. */
export async function programs(bench: Bench) {
  const { databases } = bench;
  const one = key["made anew since"];
  for (const name of ["old, without a stream", "revoked"] as const)
    await change(bench, `a key: ${name}`, revokeKey, { apiKeyId: key[name] }, null);
  const secrets = "identity_api_key_secrets";
  const held = async (side: Side) =>
    (await databases.on(side, "identity").query(`SELECT FROM ${secrets} WHERE api_key_id = $1`, [one])).rows.length;
  for (const side of sides) found(bench, `what proves a key, ${side}`, await held(side), 1);
  const version =
    1 +
    (
      await databases
        .on("native", "identity")
        .query("SELECT FROM event_store_events WHERE stream_id = $1", [`identity.api-key-${one}`])
    ).rows.length;
  await change(bench, "a key that ends", revokeKey, { apiKeyId: one }, { version, status: "revoked" });
  for (const side of sides) found(bench, `what proves a key once it ended, ${side}`, await held(side), 0);
  await change(bench, "a key that ended", revokeKey, { apiKeyId: one }, null);
  await sameKept(bench, "what was kept of keys", 6);
  await sameKeys(bench, "the keys of keys", 4);
}

/** Where a database fails, nobody knows what came of the change, and its key stays used. */
export async function failures(bench: Bench) {
  const { databases } = bench;
  const made = await founded(bench, 440);
  const move = async (from: string, to: string) => {
    for (const side of sides) await databases.on(side, "identity").query(`ALTER TABLE ${from} RENAME TO ${to}`);
  };
  for (const [name, tool, table, given] of [
    ["a role", changeRole, "identity_memberships", { membershipId: member.wren, roleKey: "viewer" }],
    ["an invitation", cancel, "identity_invitations", { invitationId: invitation.waiting }],
    ["a key", revokeKey, "identity_api_keys", { apiKeyId: key["Wren's"] }],
  ] as const) {
    const ask = asks(tool, given, operator(bench));
    await move(table, `${table}_away`);
    const its = `${name} that fails`;
    expected(bench, its, await alike(bench, its, 200, ask), `${internal} ${unknown}`);
    await move(`${table}_away`, table);
    for (const door of doors)
      expected(bench, `${its}, ${door}`, await alike(bench, `${its}, ${door}`, 200, ask, door), inProgress);
  }
  const names = { accountId: made, name: shop, displayName: shop };
  await change(bench, "a change once all is there", rename, names, active(2));
  await sameKept(bench, "what was kept of failures", 5);
  await sameKeys(bench, "the keys of failures", 4);
}

/** Both sides have stored the same, in every column. */
export async function stored(bench: Bench) {
  const { compare, databases, sync } = bench;
  await sync();
  for (const [table, order] of [
    ["event_store_events", "global_position"],
    ["event_store_streams", "stream_id"],
    ["event_configuration_store_identity", "store_id"],
    ["identity_accounts", "account_id"],
    ["identity_api_key_secrets", "api_key_id"],
    ["identity_api_keys", "api_key_id"],
    ["identity_invitations", "invitation_id"],
    ["identity_memberships", "membership_id"],
    ["identity_users", "user_id"],
  ] as const) {
    const on = (side: Side) => databases.on(side, "identity");
    const rows = await compare.rows(table, on, `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${order}`);
    // The one key that was there has ended.
    if (table !== "identity_api_key_secrets") compare.note(`${table} at all`, rows > 0 ? null : "none");
  }
  const closings = ["identity", "marketplace"] as const;
  for (const one of closings)
    await compare.rows(
      `the journals of ${one}`,
      (side) => databases.on(side, one),
      `SELECT concat_ws(' ', role, key, sequence, record::text) AS row
        FROM event_configuration_guard_history ORDER BY role, key, sequence`,
    );
  await chained(bench, sides, closings);
}

async function alone({ compare }: Bench, name: string, ask: Ask, door: Door = "front"): Promise<Answers> {
  const native = await compare.alone(name, "native", ask, door, 200);
  return { native, typescript: native };
}

/** One key changes something once, however many ask at once and whoever dies. */
export async function crowds(bench: Bench) {
  const { databases } = bench;
  const made = await founded(bench, 450);
  const names = (displayName: string) => ({ accountId: made, name: shop, displayName });
  const ask = (tool: Change, given: Row) => asks(tool, given, operator(bench))("native");
  const words = (answer: Answer) => wrong({ native: answer, typescript: answer });

  let before = await events(bench);
  const one = ask(rename, names("Once"));
  const crowd = Array.from({ length: 8 }, () => one);
  const once = await atOnce(bench, "one key many times", [200], crowd);
  const odd = once.map(words).filter((it) => it !== null && it !== inProgress);
  found(bench, "what else is told of one key", odd.join(), "");
  found(bench, "the events of one key", await events(bench), before + 1);

  before = await events(bench);
  const badge = { accountId: made, badgeKey: "trusted-seller" };
  const badges = Array.from({ length: 8 }, () => ask(assign, badge));
  await atOnce(bench, "one badge under many keys", [200], badges);
  found(bench, "the events of one badge", await events(bench), before + 1);

  const renamed = "identity.account.profile-updated";
  for (const isStored of [false, true]) {
    const name = `${isStored ? "as" : "before"} a name is stored`;
    const dies = ask(rename, names(name));
    before = await events(bench);
    await strike(bench, "identity", name, dies, isStored ? committing(renamed) : inserted(renamed), isStored);
    found(bench, name, await events(bench), before + Number(isStored));
    for (const wanted of [inProgress, unknown]) {
      for (const door of doors)
        expected(bench, `${name}, ${door}`, await alone(bench, `${name}, ${door}`, dies, door), wanted);
      await databases
        .control()
        .query(
          `UPDATE ${keysOf("native")} SET updated_at = updated_at - interval '2 minutes' WHERE status = 'pending'`,
        );
    }
    found(bench, `${name}, in the end`, await events(bench), before + Number(isStored));
  }
  await forget(bench);
}

/** Whoever operates the platform, for as long as Identity says so. */
export async function operating(bench: Bench) {
  await throughMemberships(bench, async (when, callers, isOperator) => {
    for (const [name, headers] of Object.entries(callers))
      for (const tool of when === during ? changes : ([suspendUser, cancel] as const)) {
        const its = `${tool} for the ${name} ${when}`;
        const may = isOperator && name !== "agent without operations" && name !== "agent that reads";
        const answers = await alike(bench, its, 200, asks(tool, ofNobody[tool], headers));
        bench.compare.note(its, (wrong(answers) === unavailable) === !may ? null : `says ${wrong(answers)}`);
      }
  });
  await forget(bench);
}

/** No log says who somebody is, how they are reached or what proves something. */
export async function logs({ compare, fixture, hosts }: Bench) {
  for (const [name, text] of [
    ["the logs", hosts.logs()],
    ["what was exported", hosts.exported()],
  ] as const)
    for (const one of [...fixture.secrets, ...minted, ...strangers, invented.wrenEmail, "agents-60", "changed 1"])
      compare.note(name, text.includes(one) ? "holds what it must not" : null);
}
