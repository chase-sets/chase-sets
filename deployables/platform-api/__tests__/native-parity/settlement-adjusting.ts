import { createHash, randomBytes } from "node:crypto";
import { module as authModule } from "@chase-sets/auth";
import { AUTH_SESSION_COOKIE_NAME } from "@chase-sets/auth-context";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import { atOnce, everyCaller, type Bench } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import { readable, type Answer, type Ask } from "./compare";
import { sides, type Side } from "./databases";
import * as held from "./identity-attempts";
import { joins, parts, whileUnknown } from "./settlement-members";
import { tellWallet, walletOf } from "./settlement-wallets";
import { ago, day, hour, minute } from "./times";
import { deaths, times, writesIn } from "./writes";

type Line = Readonly<Record<string, unknown>>;
type Door = "front" | "back";
type Headers = Readonly<Record<string, string>>;
type Snapshot = Readonly<{
  adjustment_id: string;
  status: string;
  available_balance_before: string | null;
  available_balance_after: string | null;
}>;
type Reversed = Readonly<{ original: Snapshot; reversal: Snapshot }>;

const base = "/wallet-adjustments";
const operator: CallerName = "platform admin";
const requested = "settlement.wallet-adjustment.requested";
const first = "settlement.wallet-adjustment.first-approval-recorded.v1";
const approved = "settlement.wallet-adjustment.approved";
const settled = "settlement.wallet-adjustment.posted";
const reversed = "settlement.wallet-adjustment.reversed";
const opened = "settlement.wallet.opened";
const entered = "settlement.wallet.ledger-entry-posted";
const { align, stored, dies, leaves, crowd, gaps } = writesIn("settlement");

/** The wallets that are adjusted here. Nobody else has them, so each begins without a history. */
const wallets = {
  plain: id("acc", 301),
  high: id("acc", 302),
  negative: id("acc", 303),
  halted: id("acc", 304),
  limited: id("acc", 305),
  dying: id("acc", 306),
  crowded: id("acc", 307),
  union: id("acc", 308),
  unfinished: id("acc", 309),
  /** Of somebody who adjusts wallets as well. */
  staff: id("acc", 310),
} as const;

const good: Line = {
  targetAccountId: wallets.plain,
  direction: "credit",
  amount: "25.00",
  reasonCode: "fee-correction",
};

const founded = new Set<string>();
/** Somebody who may do as the operator does, for this account, and who signed in so long ago. */
export async function signedIn(
  bench: Bench,
  n: number,
  since: number,
  account: `acc_${string}` = accounts.platform,
): Promise<Headers> {
  const { databases } = bench;
  const secret = `session_${randomBytes(24).toString("base64url")}`;
  const [user, sessionId] = [id("usr", n), id("ses", 1_000 + n)];
  const email = `member-${n}@example.test`;
  const expires = new Date(Date.now() + hour).toISOString();
  const began = new Date(Date.now() - since).toISOString();
  const streamId = `auth.session-${sessionId}`;
  const isNew = account !== accounts.platform && !founded.has(account);
  founded.add(account);
  await joins(bench, n, account);
  for (const side of sides) {
    const db = databases.on(side, "auth");
    if (isNew)
      await insert(db, "auth_identity_accounts", {
        account_id: account,
        name: "staff",
        display_name: "staff",
        account_type: "personal",
        status: "active",
      });
    await insert(db, "auth_identity_user_memberships", {
      membership_id: id("mbr", n),
      user_id: user,
      account_id: account,
      role_key: "platform-admin",
      role_permissions: [],
      status: "active",
    });
    await insert(db, "auth_identity_users", {
      user_id: user,
      display_name: `Member ${n}`,
      given_name: "Member",
      family_name: String(n),
      primary_email: email,
      status: "active",
      contact_methods: [{ type: "email", value: email, verifiedAt: "2026-12-01T00:00:00.000Z" }],
      social_login_links: [],
    });
    await authModule.createServices(db, {}).sessions.commandHandler({
      streamId,
      command: {
        type: "StartSession",
        sessionId,
        userId: user,
        accountId: account,
        availableAccountIds: [account],
        authenticationMethod: "passkey",
        expiresAt: expires,
      },
      context: {
        tenantId: "tnt_identity",
        audit: { performedByUserId: user, forAccountId: account },
      } as unknown as EventStoreContext,
    });
    await db.query("UPDATE event_store_events SET recorded_at = $2 WHERE stream_id = $1", [streamId, began]);
    await insert(db, "identity_session_tokens", {
      session_id: sessionId,
      token_hash: createHash("sha256").update(secret).digest("hex"),
      expires_at: expires,
    });
  }
  return { cookie: `${AUTH_SESSION_COOKIE_NAME}=${secret}` };
}
const people = new Map<number, Promise<Headers>>();
const person = (n: number, account?: `acc_${string}`) => (bench: Bench) => {
  const known = people.get(n) ?? signedIn(bench, n, 0, account);
  people.set(n, known);
  return known;
};
type Person = ReturnType<typeof person>;
/** Two who approve what the operator asked for, two signed in to an account of their own, and one who has it besides. */
const [other, another] = [person(21), person(25)];
const [staff, colleague, member] = [person(26, wallets.staff), person(27, wallets.staff), person(28)];

const post = ({ at }: Bench, path: string, body: unknown, headers: Headers = {}): Ask =>
  at(`${base}${path}`, operator, { method: "POST", body, headers });
const create = (bench: Bench, change: Line = {}, headers?: Headers) => post(bench, "", { ...good, ...change }, headers);
const approve = async (bench: Bench, one: string, who: Person = other, body: unknown = {}) =>
  post(bench, `/${one}/approve`, body, await who(bench));
const reject = async (bench: Bench, one: string, body: unknown = {}) =>
  post(bench, `/${one}/reject`, body, await other(bench));
const reverse = (bench: Bench, one: string, body: unknown = {}) => post(bench, `/${one}/reverse`, body);

/** What is in force of one of the two policies. The TypeScript API reads it again when what it knows is a second old. */
async function set({ databases }: Bench, policy: "limits" | "controls", value: unknown) {
  const key = `settlement.wallet-adjustment-${policy}`;
  for (const side of sides) {
    const db = databases.on(side, "settlement");
    await db.query("DELETE FROM platform_policy_documents WHERE policy_key = $1", [key]);
    await insert(db, "platform_policy_documents", {
      document_id: id("pol", policy === "limits" ? 901 : 902),
      policy_key: key,
      context_name: "settlement",
      schema_summary: "",
      status: "active",
      value: JSON.stringify(value),
      effective_from: ago(day),
      effective_until: null,
      created_at: ago(day),
      updated_at: ago(day),
      stream_version: 1,
    });
  }
  await new Promise((resolve) => setTimeout(resolve, 1_100));
}
const roomy: Line = {
  haltNewActions: false,
  perAdjustmentMaxAmount: "1000000.00",
  perAccountWindowMaxAmount: "10000000.00",
  perAccountWindowMaxCount: 10_000,
  perOperatorWindowMaxAmount: "100000000.00",
  perOperatorWindowMaxCount: 10_000,
  windowHours: 24,
};
const launched: Line = {
  highValueCreditThresholdAmount: "500.00",
  highValueDebitThresholdAmount: "500.00",
  recentAuthMaxAgeMinutes: 15,
};

/** What the native side says of it, whatever the status. An answer that says something else altogether differs. */
function is({ compare }: Bench, name: string, told: () => unknown, right: unknown) {
  let said: unknown;
  try {
    said = told();
  } catch (error) {
    said = String(error);
  }
  const [has, not] = [JSON.stringify(said), JSON.stringify(right)];
  compare.note(name, has === not ? null : `has ${has}, not ${not}`);
}

/**
 * Both say the same of what an adjustment would do. What it calls the balance it saw is made of when the wallet
 * last changed as well, so each side's is worked out from what that side stored.
 */
async function look(bench: Bench, name: string, change: Line = {}, headers?: Headers) {
  const body: Line = { ...good, ...change };
  const answers = await bench.compare.same(name, 200, post(bench, "/preview", body, headers), {
    told: ({ text }) => readable(text.replace(/wbr_[0-9a-f]{24}/u, "wbr")),
  });
  const of = (answer: Answer) => answer.json<Readonly<Record<string, string>>>();
  const seen = async (side: Side) => {
    const { rows } = await bench.databases.on(side, "settlement").query<{ entries: string; last: Line | null }>(
      `SELECT count(*) FILTER (WHERE event_type = $2) AS entries,
          (array_agg(payload ORDER BY stream_version DESC))[1] AS last
        FROM event_store_events WHERE stream_id = 'settlement.wallet-' || $1`,
      [body.targetAccountId, entered],
    );
    const { entries, last } = rows[0]!;
    const { available_balance_before, pending_balance_amount, negative_balance_status, balance_revision } = of(
      answers[side],
    );
    const updated = last?.enteredAt ?? last?.recoveredAt ?? last?.postedAt ?? last?.openedAt ?? "none";
    const basis = [entries, available_balance_before, pending_balance_amount, negative_balance_status, updated];
    const right = `wbr_${createHash("sha256").update(basis.join("|")).digest("hex").slice(0, 24)}`;
    bench.compare.note(`${name}: ${side}`, balance_revision === right ? null : `saw ${balance_revision}, not ${right}`);
    return balance_revision!;
  };
  return { ...answers, seen: { typescript: await seen("typescript"), native: await seen("native") } };
}

/** Both say the same of it, and nothing more is stored. */
async function unchanged(bench: Bench, name: string, status: number, ask: Ask, door?: Door) {
  const before = await stored(bench);
  const answers = await bench.compare.same(name, status, ask, { door });
  bench.compare.note(name, (await stored(bench)) === before ? null : "was stored");
  return answers;
}

type Refusal = Readonly<{ code: string; message: string; details?: readonly Readonly<{ code: string }>[] }>;
const refusalOf = (answer: Answer) => answer.json<Readonly<{ error: Refusal }>>().error;
/** Both refuse it alike, and the native one with these codes. */
async function refused(bench: Bench, name: string, status: number, ask: Ask, codes: readonly string[]) {
  const { native } = await bench.compare.same(name, status, ask);
  const said = () => [refusalOf(native).code, ...(refusalOf(native).details ?? []).map(({ code }) => code)];
  is(bench, name, said, codes);
}
/** Both refuse it in these words. */
async function told(bench: Bench, name: string, ask: Ask, message: string, door?: Door) {
  const { native } = await bench.compare.same(name, 409, ask, { door });
  is(bench, name, () => refusalOf(native).message, message);
}
const onlyRequested = "Only a requested Wallet Adjustment can be approved.";
const onlyPosted = "Only a posted Wallet Adjustment can be reversed.";
const notByWhoAsked = "A Wallet Adjustment cannot be approved by its requester.";

/** Both store the same one, whose id is made from what was asked. */
async function asked(bench: Bench, name: string, change: Line, headers?: Headers, door?: Door) {
  const { native } = await bench.compare.same(name, 201, create(bench, change, headers), { door });
  // Whoever approves it looks for its page first.
  await bench.sync();
  return native.json<Snapshot>().adjustment_id;
}
/** Both ask for the same reversal, which waits for who approves it. */
async function reversal(bench: Bench, name: string, one: string, body?: unknown) {
  const { native } = await bench.compare.same(name, 201, reverse(bench, one, body));
  const answer = native.json<Reversed>();
  is(bench, name, () => [answer.original.status, answer.reversal.status], ["posted", "requested"]);
  await bench.sync();
  return answer.reversal.adjustment_id;
}
const balances = (
  bench: Bench,
  name: string,
  answer: Answer,
  right: readonly [string, string] | readonly [null, null],
) =>
  is(
    bench,
    name,
    () => {
      const { available_balance_before, available_balance_after } = answer.json<Snapshot>();
      return [available_balance_before, available_balance_after];
    },
    right,
  );

/** Nothing is stored of a request that is no good, and both say the same of it. */
export async function refusals(bench: Bench) {
  const { compare } = bench;
  await set(bench, "limits", roomy);
  await set(bench, "controls", launched);
  await align(bench);
  const before = await stored(bench);
  const long = (length: number) => "x".repeat(length);
  for (const [part, field, code] of [
    [{ direction: "Credit" }, "direction", "invalid_direction"],
    [{ direction: null }, "direction", "invalid_direction"],
    [{ direction: ["credit"] }, "direction", "invalid_direction"],
    [{ currencyCode: "eur" }, "currencyCode", "unsupported_currency"],
    [{ reasonCode: "goodwill" }, "reasonCode", "invalid_reason_code"],
    [{ reasonCode: "" }, "reasonCode", "invalid_reason_code"],
    [{ reasonCode: 7 }, "reasonCode", "invalid_reason_code"],
    ...["", "0", "0.00", "-1", "1.005", "1e2", "$5", "5,00", null, {}, [1, 2], true].map(
      (amount) => [{ amount }, "amount", "invalid_amount"] as const,
    ),
    [{ amount: "1000000.01" }, "amount", "amount_out_of_bounds"],
    [{ amount: 1_000_001 }, "amount", "amount_out_of_bounds"],
  ] as const)
    for (const path of ["", "/preview"]) {
      const name = `${path || "a request"} with ${JSON.stringify(part)}`;
      const { native } = await compare.same(name, 400, post(bench, path, { ...good, ...part }));
      const said = () => (refusalOf(native).details as unknown as readonly Line[]).map((one) => [one.field, one.code]);
      is(bench, name, said, [[field, code]]);
    }
  for (const targetAccountId of [undefined, null, "", "acc", id("usr", 1), 5, `${wallets.plain} `])
    for (const path of ["", "/preview"]) {
      // It is looked at first.
      const body = { targetAccountId, direction: "up", amount: "x" };
      await compare.same(`${path} for ${JSON.stringify(targetAccountId)}`, 400, post(bench, path, body));
    }
  for (const [part, code] of [
    [{ explanation: 5 }, "invalid_explanation"],
    [{ explanation: long(501) }, "explanation_too_long"],
    [{ explanation: "\u{1f409}".repeat(251) }, "explanation_too_long"],
    [{ evidenceReferences: "one" }, "invalid_evidence_references"],
    [{ evidenceReferences: {} }, "invalid_evidence_references"],
    [{ evidenceReferences: ["one", 2] }, "invalid_evidence_references"],
    [{ evidenceReferences: Array(21).fill("") }, "too_many_evidence_references"],
    [{ evidenceReferences: ["one", long(201)] }, "evidence_reference_too_long"],
    [{ expectedBalanceRevision: 5 }, "invalid_value"],
  ] as const) {
    const name = `a request with ${JSON.stringify(part).slice(0, 60)}`;
    await refused(bench, name, 400, create(bench, part), ["validation_failed", code]);
  }
  const tooLong = ["validation_failed", "idempotency_key_too_long"];
  await refused(bench, "a key that is too long", 400, create(bench, {}, { "Idempotency-Key": long(201) }), tooLong);
  // Only this reason needs words, which is seen when the adjustment is decided.
  const wordless = create(bench, { reasonCode: "other-with-required-detail", explanation: " " });
  const needed = "Wallet Adjustment reason 'other-with-required-detail' requires a free-text explanation.";
  await told(bench, "no words where some are needed", wordless, needed);
  for (const path of ["", "/preview"]) {
    for (const body of ["", "{", "[]", '"x"', "7", "{}"])
      await compare.same(`${path} of ${body}`, 400, post(bench, path, body));
    await compare.same(`${path} of null`, 409, post(bench, path, "null"));
  }

  for (const [one, status] of [
    ["wad_nobody", 404],
    ["acc_1", 400],
    ["wad", 400],
    // It has a page, and a space before it means nothing.
    [`%20${id("wad", 1)}`, 409],
    [id("wad", 9_999), 404],
  ] as const) {
    for (const ask of [await approve(bench, one), await reject(bench, one), reverse(bench, one)])
      await compare.same(`${ask.path} of nobody`, status, ask);
  }
  // It has a page, and nobody knows how it came about.
  const page = id("wad", 18);
  await told(bench, "approved without a history", await approve(bench, page), "Wallet Adjustment does not exist.");
  const unasked = "Wallet Adjustment must be requested before rejection.";
  await told(bench, "rejected without a history", await reject(bench, page), unasked);
  await told(bench, "reversed without a history", reverse(bench, page), onlyPosted);
  await compare.same("reversed by null", 409, reverse(bench, page, "null"));
  await compare.same("reversed in too many words", 400, reverse(bench, page, { explanation: long(501) }));
  for (const body of ["[]", "", "{", '"x"'])
    await told(bench, `reversed by ${JSON.stringify(body)}`, reverse(bench, page, body), onlyPosted);
  // Who approves is who is signed in, so nobody is named, whatever else is wrong.
  for (const field of ["approvedByUserId", "elevationApprovedByUserId"])
    for (const named of [id("usr", 1), "", 7, false, {}]) {
      const body = { [field]: named, targetAccountId: 5, explanation: 5 };
      const codes = ["validation_failed", "approver_not_accepted"];
      const name = `with ${JSON.stringify(named)} for ${field}`;
      await refused(bench, `asked for ${name}`, 400, post(bench, "", body), codes);
      await refused(bench, `approved ${name}`, 400, await approve(bench, page, other, body), codes);
      await refused(bench, `reversed ${name}`, 400, reverse(bench, page, body), codes);
      await compare.same(`a look ${name}`, 200, post(bench, "/preview", { ...good, [field]: named }));
    }
  const nobody = { approvedByUserId: null, elevationApprovedByUserId: null };
  const noHistory = "Wallet Adjustment does not exist.";
  await told(bench, "approved with nobody named", await approve(bench, page, other, nobody), noHistory);
  await compare.same("approved by null", 409, await approve(bench, page, other, "null"));
  await compare.same("rejected by null", 409, await reject(bench, page, "null"));
  await compare.same("rejected with a number", 400, await reject(bench, page, { rejectionReason: 5 }));
  compare.note("what was refused", (await stored(bench)) === before ? null : "was stored");
}

/** Who may do any of it. */
export async function callers(bench: Bench) {
  const one = `${base}/${id("wad", 9_999)}`;
  await everyCaller(bench, "wallet-adjustments.create", [
    ["POST", base, 400],
    ["POST", `${base}/preview`, 400],
    ["POST", `${one}/approve`, 404, { needs: "wallet-adjustments.approve" }],
    ["POST", `${one}/reject`, 404, { needs: "wallet-adjustments.approve" }],
    ["POST", `${one}/reverse`, 404, { needs: "wallet-adjustments.reverse" }],
  ]);
}

/** Money is moved, by one host what the other was asked for, and nothing twice. */
export async function moved(bench: Bench) {
  const { compare } = bench;
  await align(bench);
  const doors = ["front", "back"] as const;
  const preview = async (name: string, change: Line, right: readonly [string, string]) => {
    const { native, seen } = await look(bench, name, change);
    balances(bench, name, native, right);
    return seen;
  };
  const { native: revision } = await preview("a wallet nobody opened", {}, ["0.00", "25.00"]);
  await preview("less than nothing", { direction: "debit", amount: "0.01" }, ["0.00", "-0.01"]);
  await preview("much of it", { amount: "500" }, ["0.00", "500.00"]);
  await preview("their own", { targetAccountId: accounts.platform }, ["0.00", "25.00"]);
  const loose = { currencyCode: " ", amount: 25, reasonCode: " fee-correction " };
  await preview("as it may be written", loose, ["0.00", "25.00"]);

  const one = await asked(bench, "one is asked for", { expectedBalanceRevision: revision });
  for (const door of doors) {
    const count = await stored(bench);
    // It is the same question, whatever they saw of the balance.
    await compare.same(`asked again, ${door}`, 201, create(bench, { expectedBalanceRevision: "wbr_other" }), { door });
    await compare.same(`asked again as a number, ${door}`, 201, create(bench, { amount: 25 }), { door });
    compare.note(`asked again, ${door}`, (await stored(bench)) === count ? null : "was stored");
  }
  await told(bench, "approved by who asked", post(bench, `/${one}/approve`, {}), notByWhoAsked);
  const notRejected = "A Wallet Adjustment cannot be rejected by its requester.";
  await told(bench, "rejected by who asked", post(bench, `/${one}/reject`, {}), notRejected);
  await told(bench, "reversed before it is posted", reverse(bench, one), onlyPosted);
  const done = await compare.same("one is approved", 200, await approve(bench, one));
  balances(bench, "one is approved", done.native, ["0.00", "25.00"]);
  for (const door of doors) await unchanged(bench, `approved again, ${door}`, 200, await approve(bench, one), door);
  const late = "Only a requested Wallet Adjustment can be rejected.";
  await told(bench, "rejected after all", await reject(bench, one), late);
  await compare.same("asked again when it is posted", 201, create(bench));

  // Each host continues what the other did.
  const words = { explanation: ' Tr\u00e8s \u{1f409} \\ "R\u00fanir"\n', evidenceReferences: [" a ", "", "b"] };
  const debit = await asked(bench, "a debit behind", { direction: "debit", amount: "5.01", ...words }, {}, "back");
  await compare.same("the debit in front", 200, await approve(bench, debit, other, "nothing"));
  const keyed = await asked(bench, "the same with a key", {}, { "Idempotency-Key": " again " });
  compare.note("a key of its own", keyed === one ? "is the first adjustment" : null);
  const again = create(bench, {}, { "Idempotency-Key": "again" });
  await compare.same("the same with the key, behind", 201, again, { door: "back" });
  const { native } = await compare.same("approved behind", 200, await approve(bench, keyed), { door: "back" });
  balances(bench, "approved behind", native, ["19.99", "44.99"]);

  const unwanted = await asked(bench, "one that is not wanted", { amount: "3" });
  await compare.same("rejected", 200, await reject(bench, unwanted, { rejectionReason: " No. " }));
  for (const door of doors) {
    const ask = await reject(bench, unwanted, { rejectionReason: "Other" });
    await compare.same(`rejected again, ${door}`, 200, ask, { door });
  }
  await told(bench, "approved after all", await approve(bench, unwanted), onlyRequested);

  // Somebody else moved the money since it was looked at.
  const seen = await preview("a wallet that is open", {}, ["44.99", "69.99"]);
  const stale = create(bench, { amount: "1.00", expectedBalanceRevision: revision });
  await refused(bench, "what was seen is old", 409, stale, ["conflict", "stale_balance_revision"]);
  const right = (side: Side) => create(bench, { amount: "1.00", expectedBalanceRevision: ` ${seen[side]} ` });
  await compare.same("what was seen is right", 201, right);
  await bench.sync();

  // A reversal is only asked for, and two others approve it.
  const back = await reversal(bench, "one is reversed", one, { explanation: " Wrong. " });
  for (const door of doors) await unchanged(bench, `reversed again, ${door}`, 201, reverse(bench, one), door);
  await told(bench, "a reversal approved by who asked", post(bench, `/${back}/approve`, {}), notByWhoAsked);
  await compare.same("a reversal approved by one", 200, await approve(bench, back));
  for (const door of doors)
    await unchanged(bench, `a reversal approved by the same one, ${door}`, 200, await approve(bench, back), door);
  await unchanged(bench, "reversed again after one approval", 201, reverse(bench, one));
  const undone = await compare.same("a reversal approved by two", 200, await approve(bench, back, another));
  balances(bench, "a reversal approved by two", undone.native, ["44.99", "19.99"]);
  await bench.sync();
  for (const door of doors) {
    const { native: after } = await unchanged(bench, `reversed when it is, ${door}`, 201, reverse(bench, one), door);
    const said = () => Object.values(after.json<Reversed>()).map(({ status }) => status);
    is(bench, `reversed when it is, ${door}`, said, ["reversed", "posted"]);
  }
  await unchanged(bench, "approved when it is reversed", 200, await approve(bench, one));

  // One that is rejected stays so, and asking again makes another.
  const unwilling = await reversal(bench, "one that is not reversed", debit);
  await compare.same("half of it approved", 200, await approve(bench, unwilling, another), { door: "back" });
  await compare.same("a reversal rejected", 200, await reject(bench, unwilling, { rejectionReason: "No." }));
  await told(bench, "a rejected reversal approved", await approve(bench, unwilling), onlyRequested);
  await bench.sync();
  const next = await reversal(bench, "asked for after a rejection", debit);
  compare.note("asked for after a rejection", next === unwilling ? "is the rejected one" : null);
  await compare.same("the next one approved", 200, await approve(bench, next));
  await compare.same("the next one approved by two", 200, await approve(bench, next, another), { door: "back" });
  await bench.sync();
  const twice = await reversal(bench, "a reversal is reversed", next);
  await compare.same("a reversal of a reversal approved", 200, await approve(bench, twice, another));
  await compare.same("a reversal of a reversal approved by two", 200, await approve(bench, twice));
  await bench.sync();
}

/** What two people approve, and what nobody may approve. */
export async function elevated(bench: Bench) {
  const { compare } = bench;
  const high = { targetAccountId: wallets.high, amount: "500.00" };
  const one = await asked(bench, "much of it", high);
  const half = await compare.same("much of it by one", 200, await approve(bench, one));
  balances(bench, "much of it by one", half.native, [null, null]);
  await unchanged(bench, "much of it by one twice", 200, await approve(bench, one));
  await bench.sync();
  await compare.same("its page after one", 200, bench.at(`${base}/${one}`, operator));
  await told(bench, "much of it by who asked", post(bench, `/${one}/approve`, {}), notByWhoAsked);
  const whole = await compare.same("much of it by two", 200, await approve(bench, one, another), { door: "back" });
  balances(bench, "much of it by two", whole.native, ["0.00", "500.00"]);
  await bench.sync();
  await compare.same("its page after two", 200, bench.at(`${base}/${one}`, operator));
  const less = await asked(bench, "just less", { ...high, amount: "499.99" });
  await compare.same("just less by one", 200, await approve(bench, less));
  const given = await asked(bench, "one given up", { ...high, amount: "501.00" });
  await compare.same("one given up, approved", 200, await approve(bench, given));
  await compare.same("one given up", 200, await reject(bench, given));
  await told(bench, "one given up, approved again", await approve(bench, given, another), onlyRequested);

  const owed = { targetAccountId: wallets.negative, direction: "debit", amount: "10.00" };
  const debit = await asked(bench, "more than there is", owed);
  await compare.same("more than there is by one", 200, await approve(bench, debit));
  const { native } = await compare.same("more than there is by two", 200, await approve(bench, debit, another));
  balances(bench, "more than there is by two", native, ["0.00", "-10.00"]);
  await look(bench, "a wallet that owes", owed);
  const paid = await asked(bench, "some of it back", { ...owed, direction: "credit", amount: "4.00" });
  await compare.same("some of it back by one", 200, await approve(bench, paid));
  const rest = await asked(bench, "the rest of it back", { ...owed, direction: "credit", amount: "6.00" });
  await compare.same("the rest of it back by one", 200, await approve(bench, rest));

  // The reasons of the first approval stay, whatever the second one sees.
  const of = { targetAccountId: wallets.union };
  for (const amount of ["499.98", "499.99"]) {
    const some = await asked(bench, `${amount} to spend`, { ...of, amount });
    await compare.same(`${amount} to spend, approved`, 200, await approve(bench, some));
  }
  const much = await asked(bench, "much of what there is", { ...of, direction: "debit", amount: "600.00" });
  await compare.same("much of what there is by one", 200, await approve(bench, much));
  const meanwhile = await asked(bench, "some of it is gone", { ...of, direction: "debit", amount: "499.00" });
  await compare.same("some of it is gone, approved", 200, await approve(bench, meanwhile));
  const both = await compare.same("much of what there was by two", 200, await approve(bench, much, another));
  const reasons = () => both.native.json<Readonly<{ elevation_reasons: unknown }>>().elevation_reasons;
  is(bench, "why two approved it", reasons, ["high-value", "negative-balance"]);
  balances(bench, "much of what there was by two", both.native, ["500.97", "-99.03"]);

  // Nobody adjusts what is their own, whichever account they are signed in to.
  const blocked = (code: string) => ["conflict", code];
  const [forOwn, ofOwn] = [blocked("self_benefiting_blocked"), blocked("approver_account_blocked")];
  const headers = await member(bench);
  await joins(bench, 28, wallets.staff);
  await joins(bench, 28, wallets.union, "revoked");
  await refused(bench, "their own", 409, create(bench, { targetAccountId: accounts.platform }), forOwn);
  const money = { targetAccountId: wallets.staff, amount: "9.00" };
  for (const [name, who] of [
    ["one of them", await staff(bench)],
    ["one who has it besides", headers],
  ] as const)
    await refused(bench, `money of staff asked for by ${name}`, 409, create(bench, money, who), forOwn);
  const theirs = await asked(bench, "money of staff", money);
  for (const [name, who] of [
    ["one of them", staff],
    ["one who has it besides", member],
  ] as const) {
    await refused(bench, `money of staff approved by ${name}`, 409, await approve(bench, theirs, who), ofOwn);
    const no = post(bench, `/${theirs}/reject`, {}, await who(bench));
    await refused(bench, `money of staff rejected by ${name}`, 409, no, ofOwn);
  }
  await compare.same("money of staff approved", 200, await approve(bench, theirs));
  await unchanged(bench, "money of staff approved again by one of them", 200, await approve(bench, theirs, member));
  for (const [name, who] of [
    ["one of them", await colleague(bench)],
    ["one who has it besides", headers],
  ] as const) {
    const back = post(bench, `/${theirs}/reverse`, {}, who);
    await refused(bench, `money of staff taken back by ${name}`, 409, back, forOwn);
  }
  await asked(bench, "money of an account they left", { targetAccountId: wallets.union, amount: "1.00" }, headers);

  // Whoever joins the account after they asked is still answered what they asked, and has no say in it.
  const before = { targetAccountId: wallets.high, amount: "2.00" };
  const early = await asked(bench, "asked for before they joined", before, headers);
  await joins(bench, 28, wallets.high);
  await unchanged(bench, "asked for again after they joined", 201, create(bench, before, headers));
  await compare.same("approved after they joined", 409, await approve(bench, early, member));
  const notTheirs = "A Wallet Adjustment cannot be rejected by its requester.";
  await told(bench, "rejected after they joined", post(bench, `/${early}/reject`, {}, headers), notTheirs);
  await parts(bench, 28, wallets.high);
  await bench.sync();
}

/** Nobody decides about money while it is not known whether it is theirs. */
export async function unknown(bench: Bench) {
  const { compare } = bench;
  const headers = await another(bench);
  const unread = ["operator_accounts_unavailable"];
  const spent = { targetAccountId: wallets.union, amount: "3.00" };
  const posted = await asked(bench, "one that is posted before", spent);
  await compare.same("one that is posted before, approved", 200, await approve(bench, posted));
  const open = await asked(bench, "one that is open", { ...spent, amount: "4.00" });
  const ofStaff = await asked(bench, "one of staff that is open", { targetAccountId: wallets.staff, amount: "4.00" });
  let n = 5;
  await whileUnknown(bench, 25, async (why, isKnown) => {
    if (isKnown) return;
    const change = { ...spent, amount: `${(n += 1)}.00` };
    await refused(bench, `a request ${why}`, 503, create(bench, change, headers), unread);
    await refused(bench, `an approval ${why}`, 503, await approve(bench, open, another), unread);
    const no = post(bench, `/${open}/reject`, {}, headers);
    await refused(bench, `a rejection ${why}`, 503, no, unread);
    await refused(bench, `a reversal ${why}`, 503, post(bench, `/${posted}/reverse`, {}, headers), unread);
    // What is done is told all the same.
    await unchanged(bench, `an approval again ${why}`, 200, await approve(bench, posted, another));
    await look(bench, `a look ${why}`, change, headers);
    const own = create(bench, { targetAccountId: accounts.platform }, headers);
    await refused(bench, `their own ${why}`, 409, own, ["conflict", "self_benefiting_blocked"]);
  });
  await compare.same("a rejection when it is known", 200, post(bench, `/${open}/reject`, {}, headers));

  // Whoever is signed in to the account may not ask, and a rejection is looked up for them too.
  const theirs = await staff(bench);
  await whileUnknown(bench, 26, async (why, isKnown) => {
    const codes = isKnown ? ["conflict", "approver_account_blocked"] : unread;
    const no = post(bench, `/${ofStaff}/reject`, {}, theirs);
    await refused(bench, `a rejection by staff ${why}`, isKnown ? 409 : 503, no, codes);
    const yes = await approve(bench, ofStaff, staff);
    await refused(bench, `an approval by staff ${why}`, 409, yes, ["conflict", "approver_account_blocked"]);
  });
  await compare.same("one of staff that was open", 200, await reject(bench, ofStaff));
  await bench.sync();
}

/** Stores events on both sides, as if an earlier release had. */
async function history({ databases }: Bench, stream: string, after: number, events: readonly [string, Line][]) {
  for (const side of sides)
    await createPostgresEventStore({ pool: databases.on(side, "settlement") }).appendToStream({
      streamId: stream,
      expectedVersion: after,
      context: {
        tenantId: "tnt_identity",
        audit: { performedByUserId: id("usr", 1), forAccountId: wallets.unfinished },
      } as unknown as EventStoreContext,
      events: events.map(([eventType, payload]) => ({ eventType, payload: payload as Record<string, string> })),
    });
}

const streamOf = (one: string) => `settlement.wallet-adjustment-${one}`;
/** One of their own, which an earlier release let the operator ask for. */
async function older(bench: Bench, n: number, change: Line, more: readonly [string, Line][] = []) {
  const one = id("wad", n);
  const request = {
    adjustmentId: one,
    ...good,
    currencyCode: "usd",
    explanation: null,
    evidenceReferences: [],
    reversalOfAdjustmentId: null,
    requestedBy: id("usr", 9),
    requestedAt: ago(minute),
    selfBenefiting: true,
    ...change,
  };
  await history(bench, streamOf(one), 0, [[requested, request], ...more]);
  await align(bench);
  await bench.sync();
  return one;
}

/** An earlier release stored an approval, its entry and its posting one after the other, and could stop between. */
export async function unfinished(bench: Bench) {
  const { compare } = bench;
  const at = "2026-12-20T10:00:00.000Z";
  const approval = (adjustmentId: string, change: Line = {}): [string, Line] => [
    approved,
    {
      adjustmentId,
      approvedBy: id("usr", 1),
      approvedAt: at,
      controls: launched,
      elevationRequired: false,
      elevationReasons: [],
      elevationApprovedBy: null,
      createsOrIncreasesNegativeBalance: false,
      reversalAfterFundsSettled: false,
      ...change,
    },
  ];
  const of = (amount: string, change: Line = {}): Line => ({ targetAccountId: wallets.unfinished, amount, ...change });
  const half = async (name: string, change: Line, given: Line = {}) => {
    const one = await asked(bench, name, change);
    await history(bench, streamOf(one), 1, [approval(one, given)]);
    await align(bench);
    return one;
  };
  const credit = await half("one that was only approved", of("70.00"));
  const halted = await half("one that is finished while all is halted", of("30.00"));
  const debit = await half("one that there is too little for", of("100.01", { direction: "debit" }));
  const overdraws = { createsOrIncreasesNegativeBalance: true };
  const allowed = await half("one that may overdraw", of("150.00", { direction: "debit" }), overdraws);
  const mine = { targetAccountId: accounts.platform };
  const waiting = await older(bench, 951, mine);
  const own = await older(bench, 952, mine, [approval(id("wad", 952))]);
  const ofStaff = await half("money of staff that was approved", { targetAccountId: wallets.staff, amount: "8.00" });
  await told(bench, "finished by who asked", post(bench, `/${credit}/approve`, {}), notByWhoAsked);
  const onlyRejected = "Only a requested Wallet Adjustment can be rejected.";
  await told(bench, "rejected when it is approved", await reject(bench, credit), onlyRejected);
  const done = await compare.same("one that was only approved is posted", 200, await approve(bench, credit));
  balances(bench, "one that was only approved is posted", done.native, ["0.00", "70.00"]);
  await set(bench, "limits", { ...roomy, haltNewActions: true });
  await compare.same("one is finished while all is halted", 200, await approve(bench, halted), { door: "back" });
  await set(bench, "limits", roomy);
  const tooLow = "Available balance is too low for this ledger entry.";
  await told(bench, "one that there is too little for", await approve(bench, debit), tooLow);
  const over = await compare.same("one that may overdraw", 200, await approve(bench, allowed));
  balances(bench, "one that may overdraw", over.native, ["100.00", "-50.00"]);
  const blocked = (code: string) => ["conflict", code];
  for (const [name, one] of [
    ["waits", waiting],
    ["was approved", own],
  ] as const) {
    const theirOwn = await approve(bench, one, staff);
    await refused(bench, `their own that ${name}`, 409, theirOwn, blocked("self_benefiting_blocked"));
  }
  const rejected = post(bench, `/${waiting}/reject`, {}, await staff(bench));
  await compare.same("their own that waits, rejected", 200, rejected);
  const theirs = await approve(bench, ofStaff, staff);
  await refused(bench, "money of staff by one of them", 409, theirs, blocked("approver_account_blocked"));

  // The wallet has the entry, and the adjustment does not say so.
  const entry = await half("one that was entered", of("5.00"));
  const ledgerEntryId = `led_${createHash("sha256").update(`${entry}:ledger`).digest("hex").slice(0, 26)}`;
  const { rows } = await bench.databases.on("native", "settlement").query<{
    version: string;
  }>("SELECT current_version AS version FROM event_store_streams WHERE stream_id = $1", [`settlement.wallet-${wallets.unfinished}`]);
  const given = { kind: "adjustment", description: "Wallet adjustment: fee-correction", postedAt: at };
  const events = [walletOf(wallets.unfinished).posted(ledgerEntryId, "credit", "5.00", given)];
  await tellWallet(bench, wallets.unfinished, events, Number(rows[0]!.version));
  await align(bench);
  const known = await compare.same("one that was entered is posted", 200, await approve(bench, entry));
  balances(bench, "one that was entered is posted", known.native, ["-50.00", "-45.00"]);
  await bench.sync();

  // A reversal was posted, and what it reverses does not say so.
  const reversalOf = await reversal(bench, "one whose reversal was posted", entry);
  await history(bench, streamOf(reversalOf), 1, [
    approval(reversalOf, { elevationRequired: true, elevationReasons: ["reversal-after-settlement"] }),
    [
      settled,
      {
        adjustmentId: reversalOf,
        ledgerEntryId: id("led", 990),
        postedAt: at,
        availableBalanceBefore: "-45.00",
        availableBalanceAfter: "-50.00",
      },
    ],
  ]);
  await align(bench);
  const { native } = await compare.same("one that was reversed says so", 201, reverse(bench, entry));
  is(bench, "one that was reversed says so", () => Object.values(native.json<Reversed>()).map(({ status }) => status), [
    "reversed",
    "posted",
  ]);
  await bench.sync();
}

/** What the two policies and the sign-in allow. What was begun may be finished whatever they say. */
export async function guarded(bench: Bench) {
  const { compare } = bench;
  const before = await stored(bench);
  for (const [n, name, since] of [
    [22, "a sign-in that is old", 16 * minute],
    [23, "a sign-in that is still to come", -5 * minute],
  ] as const) {
    const headers = await signedIn(bench, n, since);
    // It is looked at before the id and before the body.
    for (const [path, body] of [
      ["", "null"],
      ["/x/approve", "{"],
      ["/x/reverse", {}],
    ] as const)
      await refused(bench, `${name}: ${path}`, 401, post(bench, path, body, headers), ["step_up_required"]);
    await look(bench, `${name}: a look`, {}, headers);
    await compare.same(`${name}: a rejection`, 400, post(bench, "/x/reject", {}, headers));
  }
  const old = await signedIn(bench, 24, 16 * minute);
  await set(bench, "controls", { ...launched, recentAuthMaxAgeMinutes: 60 });
  await compare.same("a sign-in that is recent enough by now", 400, post(bench, "", {}, old));
  compare.note("what was refused", (await stored(bench)) === before ? null : "was stored");

  const change = (n: number): Line => ({ targetAccountId: wallets.halted, amount: `${n}.00` });
  await set(bench, "controls", launched);
  const waiting = await asked(bench, "one that waits", change(1));
  const failing = await asked(bench, "one that waits too", change(2));
  for (const [name, value] of [
    ["controls without a value", {}],
    ["controls that are a list", []],
    ["no time to sign in", { ...launched, recentAuthMaxAgeMinutes: 0 }],
  ] as const) {
    await set(bench, "controls", value);
    await compare.same(`${name}: a request`, 400, create(bench, change(3)));
    await compare.same(`${name}: an approval`, 400, await approve(bench, waiting));
    await compare.same(`${name}: a reversal`, 400, reverse(bench, waiting));
    // Here it is not the sign-in that asks for them.
    await compare.same(`${name}: a look`, 409, post(bench, "/preview", good));
  }
  await set(bench, "controls", launched);

  const halt = () => set(bench, "limits", { ...roomy, haltNewActions: true });
  const halted = ["wallet_adjustments_halted"];
  await halt();
  await refused(bench, "a request while all is halted", 503, create(bench, change(3)), halted);
  await refused(bench, "an approval while all is halted", 503, await approve(bench, waiting), halted);
  await compare.same("asked again while all is halted", 201, create(bench, change(1)));
  await compare.same("a rejection while all is halted", 200, await reject(bench, failing));
  await look(bench, "a look while all is halted", change(3));
  await set(bench, "limits", { haltNewActions: "yes" });
  await compare.same("limits nobody can read", 409, create(bench, change(3)));
  await set(bench, "limits", roomy);
  const { native } = await compare.same("approved when it goes on", 200, await approve(bench, waiting));
  balances(bench, "approved when it goes on", native, ["0.00", "1.00"]);
  await bench.sync();
  await halt();
  await refused(bench, "a reversal while all is halted", 503, reverse(bench, waiting), halted);
  await set(bench, "limits", roomy);
  const back = await reversal(bench, "reversed when it goes on", waiting);
  await compare.same("its first approval", 200, await approve(bench, back));
  await halt();
  await unchanged(bench, "reversed again while all is halted", 201, reverse(bench, waiting));
  await refused(bench, "a second approval while all is halted", 503, await approve(bench, back, another), halted);
  await refused(bench, "the first again while all is halted", 503, await approve(bench, back), halted);
  await unchanged(bench, "approved again while all is halted", 200, await approve(bench, waiting));
  await set(bench, "limits", roomy);
  await compare.same("its second approval", 200, await approve(bench, back, another));
  await bench.sync();

  // What was posted counts, and so does what may still be approved. What was rejected does not.
  const limited = (amount: string): Line => ({ targetAccountId: wallets.limited, amount });
  const some = await asked(bench, "some of what there may be", limited("60.00"));
  await compare.same("some of it posted", 200, await approve(bench, some));
  const waits = await asked(bench, "some that is only asked for", limited("30.00"));
  const limit = "wallet_adjustment_limit_exceeded";
  const tight = { ...roomy, perAccountWindowMaxAmount: "100.00", perAccountWindowMaxCount: 6, windowHours: 1 };
  await set(bench, "limits", tight);
  const [amount, count] = ["per-account-window-max-amount", "per-account-window-max-count"];
  await refused(bench, "more than its share", 429, create(bench, limited("10.01")), [limit, amount]);
  const last = await asked(bench, "all of its share", limited("10.00"));
  await refused(bench, "a little more", 429, create(bench, limited("0.01")), [limit, amount]);
  await compare.same("asked again when there is no more", 201, create(bench, limited("10.00")));
  await compare.same("one is rejected", 200, await reject(bench, waits));
  await refused(bench, "more than was given back", 429, create(bench, limited("30.01")), [limit, amount]);
  // In other words, because the same question is still the one that was rejected.
  await asked(bench, "all that was given back", { ...limited("30.00"), explanation: "Again." });
  // Nobody may approve one of their own, so its amount takes nothing from the share. It is one more request.
  await older(bench, 953, limited("99.00"));
  await compare.same("a debit counts as well", 200, await reject(bench, last));
  await asked(bench, "a debit in the place of a credit", { ...limited("10.00"), direction: "debit" });
  await refused(bench, "once more", 429, create(bench, limited("1.00")), [limit, amount, count]);

  // What was asked for long ago still counts until it is rejected, and what was posted long ago does not.
  const longAgo = ago(2 * hour);
  const backdate = async (kind: string, field: string) => {
    for (const side of sides)
      await bench.databases.on(side, "settlement").query(
        `UPDATE event_store_events SET payload = jsonb_set(payload, ARRAY[$1], to_jsonb($2::text))
          WHERE event_type = $3 AND stream_id IN (SELECT stream_id FROM event_store_events
            WHERE event_type = $4 AND payload ->> 'targetAccountId' = $5)`,
        [field, longAgo, kind, requested, wallets.limited],
      );
  };
  await backdate(requested, "requestedAt");
  await refused(bench, "no less for what was asked long ago", 429, create(bench, limited("0.02")), [limit, amount]);
  await backdate(settled, "postedAt");
  await refused(bench, "too much after what was posted long ago", 429, create(bench, limited("60.01")), [
    limit,
    amount,
  ]);
  await asked(bench, "as much as was posted long ago", { ...limited("60.00"), explanation: "Again." });

  // All that is wrong is told at once.
  const operators = ["per-operator-window-max-amount", "per-operator-window-max-count"];
  const least = { perAdjustmentMaxAmount: "0.50", perOperatorWindowMaxAmount: "0.01", perOperatorWindowMaxCount: 1 };
  await set(bench, "limits", { ...tight, ...least, perAccountWindowMaxCount: 1 });
  const all = [limit, "per-adjustment-max-amount", amount, count, ...operators];
  await refused(bench, "too much of everything", 429, create(bench, limited("41.00")), all);
  // Another operator has asked for nothing yet.
  const theirs = post(bench, "", { ...good, ...limited("0.51") }, await another(bench));
  const ofTheirs = [limit, "per-adjustment-max-amount", amount, count, operators[0]!];
  await refused(bench, "too much for another operator", 429, theirs, ofTheirs);
  const reversing = reverse(bench, some);
  await refused(bench, "a reversal is limited too", 429, reversing, all);
  await set(bench, "limits", roomy);

  // A zero cannot be stored, and is refused in the words of the database.
  await compare.same("a zero in the words", 409, create(bench, { explanation: "a\0b" }));
  await compare.same("a zero in a reference", 409, create(bench, { evidenceReferences: ["a\0b"] }));
  await align(bench);
  const evidenceReferences = Array.from({ length: 20 }, () => "\u{1f409}".repeat(100));
  await asked(bench, "as much as may be said", { explanation: "\u{1f409}".repeat(250), evidenceReferences });
}

/** Somebody else has the adjustment for a moment. */
export async function heldUp(bench: Bench) {
  const { compare } = bench;
  const one = await asked(bench, "one that is held", { targetAccountId: wallets.dying, amount: "7.00" });
  const stream = `settlement.wallet-adjustment-${one}`;
  const row = (client: PgPoolClient) =>
    client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [stream]);
  const ask = await approve(bench, one);
  await held.blocking(
    bench,
    row,
    async (release) => {
      const answer = compare.same("an approval that waits for a moment", 200, ask);
      await held.waiting(bench, "settlement");
      await release();
      await answer;
    },
    "settlement",
  );
  await align(bench);
  await bench.sync();

  // Requests of one account, or of one operator, are counted one after the other.
  for (const [n, [of, who]] of (
    [
      ["account", wallets.dying],
      ["operator", id("usr", 9)],
    ] as const
  ).entries()) {
    const key = `settlement.wallet-adjustment-limits:${of}:${who}`;
    const lock = (client: PgPoolClient) => client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
    await held.blocking(
      bench,
      lock,
      async (release) => {
        const change = { targetAccountId: wallets.dying, amount: `8.0${n}` };
        const answer = compare.same(`a request that waits for another of the ${of}`, 201, create(bench, change));
        await held.waiting(bench, "settlement");
        await release();
        await answer;
      },
      "settlement",
    );
  }
  await align(bench);
  await bench.sync();
}

/** The host dies on its way, and whoever asks again finds the money moved once. */
export async function failures(bench: Bench) {
  const { compare } = bench;
  const target = { targetAccountId: wallets.dying };
  const [event, commit] = deaths(requested);
  await dies(bench, event, create(bench, { ...target, amount: "11.00" }), 409);
  await asked(bench, "asked again after a death", { ...target, amount: "11.00" });
  await dies(bench, commit, create(bench, { ...target, amount: "12.00" }), 409, 201);
  await asked(bench, "asked again after a late death", { ...target, amount: "12.00" });

  // Whatever is being stored when the host dies, nothing of it is there. The first of a wallet opens it.
  const nothing = async (name: string, one: string, status: string) => {
    const { native } = await compare.same(`its history after ${name}`, 200, await approve(bench, one));
    is(bench, `its history after ${name}`, () => native.json<Snapshot>().status, status);
    await bench.sync();
  };
  for (const [n, [kind, targetAccountId]] of (
    [
      [approved, wallets.dying],
      [opened, id("acc", 320)],
      [entered, id("acc", 321)],
      [settled, wallets.dying],
    ] as const
  ).entries()) {
    const one = await asked(bench, `one that dies at ${kind}`, { targetAccountId, amount: `${21 + n}.00` });
    const before = await stored(bench);
    await dies(bench, deaths(kind)[0], await approve(bench, one), 409);
    compare.note(`a death at ${kind}`, (await stored(bench)) === before ? null : "left something");
    await nothing(`a death at ${kind}`, one, "posted");
    if (kind !== settled) continue;
    const back = await reversal(bench, "one that is to be reversed", one);
    await dies(bench, deaths(first)[0], await approve(bench, back), 409);
    await nothing("a death at a first approval", back, "requested");
    const middle = await stored(bench);
    await dies(bench, deaths(reversed)[0], await approve(bench, back, another), 409);
    compare.note("a death at a reversal", (await stored(bench)) === middle ? null : "left something");
    await dies(bench, deaths(reversed)[1], await approve(bench, back, another), 409);
    await unchanged(bench, "approved again after it was reversed", 200, await approve(bench, back, another));
    await bench.sync();
    await unchanged(bench, "asked again after it was reversed", 201, reverse(bench, one));
  }
  const last = await asked(bench, "one that is posted when the host dies", { ...target, amount: "31.00" });
  await dies(bench, deaths(settled)[1], await approve(bench, last), 409);
  await unchanged(bench, "approved again after a late death", 200, await approve(bench, last));
  await bench.sync();
  const gone = await asked(bench, "one whose caller leaves", { ...target, amount: "32.00" });
  await leaves(bench, deaths(approved)[0][1], await approve(bench, gone), 3);
  await unchanged(bench, "approved again after a caller left", 200, await approve(bench, gone));
  await bench.sync();
}

/** What the native side stored of a wallet: how many entries it has, and what its adjustments moved. */
async function sums({ databases }: Bench, account: string) {
  const { rows } = await databases.on("native", "settlement").query<Readonly<Record<string, string>>>(
    `WITH entries AS (SELECT payload ->> 'ledgerEntryId' AS entry FROM event_store_events
          WHERE stream_id = 'settlement.wallet-' || $1 AND event_type = $2)
      SELECT (SELECT count(*) FROM entries) AS entries,
        (SELECT count(DISTINCT entry) FROM entries) AS different,
        count(*) FILTER (WHERE status IN ('posted', 'reversed')) AS posted,
        coalesce(sum(CASE direction WHEN 'credit' THEN amount ELSE -amount END)
          FILTER (WHERE status IN ('posted', 'reversed')), 0)::text AS moved,
        (SELECT available_balance_amount::text FROM settlement_wallet_pages WHERE account_id = $1) AS balance
      FROM settlement_wallet_adjustment_pages WHERE target_account_id = $1`,
    [account, entered],
  );
  return rows[0]!;
}

/** Many at once, half at either host. The two sides differ from here on. */
export async function races(bench: Bench) {
  const { compare } = bench;
  const only = async (name: string, change: Line) => {
    const ask = create(bench, { targetAccountId: wallets.crowded, ...change });
    const answer = await compare.alone(name, "native", ask, "front", 201);
    await bench.sync();
    return answer.json<Snapshot>().adjustment_id;
  };
  /** Each entry is of one adjustment that says it was posted, and the balance is all of them. */
  const whole = async (when: string, account: string = wallets.crowded) => {
    await bench.sync();
    const { entries, different, posted, moved: sum, balance } = await sums(bench, account);
    const isWhole = entries === posted && different === entries && Number(sum) === Number(balance);
    compare.note(when, isWhole ? null : `${entries} entries for ${posted} of ${sum}, and a balance of ${balance}`);
    return Number(posted);
  };

  const same = times(() => create(bench, { targetAccountId: wallets.crowded, amount: "2.00" }));
  await crowd(bench, "one asked for many times", [201], same, () => 1);
  const one = await only("one asked for once more", { amount: "2.00" });
  const approval = await approve(bench, one);
  // Approved, opened, entered and posted, whoever did which.
  await crowd(
    bench,
    "one approved many times",
    [200],
    times(() => approval),
    () => 4,
  );
  await whole("one approved many times");
  await crowd(
    bench,
    "one reversed many times",
    [201],
    times(() => reverse(bench, one)),
    () => 1,
  );
  const { reversal: back } = (
    await compare.alone("one reversed once more", "native", reverse(bench, one), "front", 201)
  ).json<Reversed>();
  await bench.sync();
  // One is the first and another the second: the first approval, then four events and the end of what it reverses.
  const two = [await approve(bench, back.adjustment_id), await approve(bench, back.adjustment_id, another)] as const;
  await crowd(
    bench,
    "one reversal approved by two many times",
    [200],
    times((n) => two[n % 4 < 2 ? 0 : 1]),
    () => 5,
  );
  await whole("one reversal approved by two many times");

  // However many ask at once, no more is asked for than there may be.
  await set(bench, "limits", { ...roomy, perAccountWindowMaxAmount: "100.00" });
  const share = (n: number) =>
    create(bench, { targetAccountId: wallets.crowded, amount: `30.0${n % 10}`, explanation: `${n}` });
  await crowd(bench, "more than there may be", [201, 429], times(share), (done) => (done === 3 ? 3 : -1));
  await set(bench, "limits", roomy);

  const approvals: Ask[] = [];
  for (let n = 0; n < 12; n += 1)
    approvals.push(await approve(bench, await only(`one of many ${n}`, { amount: `${10 + n}.00` })));
  await atOnce(bench, "many of one wallet", [200, 409], approvals);
  await whole("many of one wallet");
  // Who was overtaken too often asks again.
  for (const ask of approvals) await compare.alone("one of many again", "native", ask);
  const posted = await whole("many of one wallet, again");
  compare.note("many of one wallet", posted === approvals.length + 2 ? null : `are ${posted}`);

  const contested = await only("one that two decide about", { amount: "3.00" });
  const [yes, no] = [await approve(bench, contested), await reject(bench, contested)];
  const decided = await atOnce(
    bench,
    "two decisions",
    [200, 409],
    times((n) => (n % 4 < 2 ? yes : no)),
  );
  const done = decided.filter(({ status }) => status === 200).map((answer) => answer.json<Snapshot>().status);
  compare.note("two decisions", new Set(done).size === 1 ? null : `are ${done.join()}`);
  await whole("two decisions");

  await gaps(bench);
}
