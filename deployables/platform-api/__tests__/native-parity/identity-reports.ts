import type { PgPoolClient } from "@chase-sets/event-core-postgres";
import { atOnce, type Bench } from "./bench";
import { accounts, id, refusal, type CallerName } from "./callers";
import type { Ask } from "./compare";
import { blocking, events, keyOf, waiting } from "./identity-attempts";
import { account } from "./identity-fixtures";
import { one as profile } from "./identity-reads";

/** What somebody says of an account. It may not be logged. */
export const complaint = "Sells what nobody ever made";

const said = (word: string, change: Readonly<Record<string, unknown>> = {}) => ({
  attemptId: keyOf(word),
  reason: "other",
  details: complaint,
  ...change,
});
const report = ({ at }: Bench, target: string, body: unknown, caller: CallerName = "owner") =>
  at(`${profile(target)}/profile-reports`, caller, { method: "POST", body });

export async function reported(bench: Bench) {
  const { compare } = bench;
  const code = (of: string) => JSON.stringify({ error: { code: of } });
  const invalid = code("invalid_profile_report");
  const target = account.removed;
  /** Asks, and says how many events that stored. */
  const same = async (
    name: string,
    status: number,
    ask: Ask,
    text: string,
    stored = 0,
    door: "front" | "back" = "front",
  ) => {
    const before = await events(bench);
    const { native } = await compare.same(`a report: ${name}`, status, ask, { door });
    compare.note(`a report: ${name}`, native.text === text ? null : `is ${native.text}`);
    const made = (await events(bench)) - before;
    compare.note(`a report: ${name}`, made === stored ? null : `stored ${made}`);
    // Whoever is nobody is told so before the report is looked at.
    const mayBeKept = status !== 401 && native.headers["cache-control"] !== "no-store";
    compare.note(`a report: ${name}`, mayBeKept ? "may be kept" : null);
  };
  const good = said("r-1st");
  for (const [name, status, ask, text] of [
    [
      "by nobody",
      401,
      report(bench, target, "{", "nobody"),
      JSON.stringify({ error: { code: "authentication_required", message: "Authentication required." } }),
    ],
    ["that is no JSON", 400, report(bench, target, "{"), invalid],
    ["that is empty", 400, report(bench, target, ""), invalid],
    ["that is a list", 400, report(bench, target, [good]), invalid],
    ["without a reason", 400, report(bench, target, { ...good, reason: undefined }), invalid],
    ["for a reason nobody knows", 400, report(bench, target, { ...good, reason: "Other" }), invalid],
    ["without details", 400, report(bench, target, { ...good, details: undefined }), invalid],
    ["with a number for details", 400, report(bench, target, { ...good, details: 7 }), invalid],
    ["with a zero in it", 400, report(bench, target, { ...good, details: "a\0b" }), invalid],
    [
      "with half a character",
      400,
      report(bench, target, '{"attemptId":"x","reason":"other","details":"\\ud83c"}'),
      invalid,
    ],
    ["that is too long", 400, report(bench, target, { ...good, details: "\u{1f0a1}".repeat(501) }), invalid],
    ["with more to say", 400, report(bench, target, { ...good, more: 1 }), invalid],
    ["with a key of another kind", 400, report(bench, target, { ...good, attemptId: id("att", 1) }), invalid],
    ["of a user", 400, report(bench, id("usr", 1), good), invalid],
    ["of an odd id", 400, report(bench, "acc_1.", good), invalid],
    ["of an id that is too long", 400, report(bench, `acc_${"1".repeat(129)}`, good), invalid],
  ] as const)
    await same(name, status, ask, text);

  const received = JSON.stringify({ status: "received" });
  const conflict = code("attempt_conflict");
  const again = { ...good, attemptId: good.attemptId.toUpperCase(), details: ` ${complaint}\u00a0` };
  await same("a first one", 202, report(bench, target, good), received, 1);
  for (const door of ["front", "back"] as const) {
    await same(`a first one, again, ${door}`, 202, report(bench, target, again), received, 0, door);
    const other = report(bench, target, { ...good, reason: "impersonation-or-deception" });
    await same(`another reason with its key, ${door}`, 409, other, conflict, 0, door);
    await same(`another account with its key, ${door}`, 409, report(bench, account.repeated, good), conflict, 0, door);
    await same(`a second one, ${door}`, 202, report(bench, target, said(`r-2${door}`.slice(0, 6))), received, 0, door);
  }
  // Whoever reports is told the same.
  for (const [n, [name, of]] of Object.entries({
    "their own": accounts.owner,
    "one nobody has": account.nobody,
    "one that is closed": account.closed,
    "one that is suspended": accounts.stranger,
    "one with an event nobody knows": account.unreadable,
  }).entries()) {
    const stored = of === account.unreadable ? 1 : 0;
    await same(name, 202, report(bench, of, said(`r-n${n}`, { details: null })), received, stored);
    await same(`${name}, again`, 202, report(bench, of, said(`r-n${n}`, { details: " " })), received, 0, "back");
  }
  await same("by the host behind", 202, report(bench, account.repeated, said("r-back")), received, 1, "back");
  await same("by the host behind, again", 202, report(bench, account.repeated, said("r-back")), received);

  for (const [n, [name, caller]] of Object.entries(bench.fixture.callers).entries()) {
    const ask = report(bench, account.nameless, said(`r-w${n}`), name as CallerName);
    await compare.same(`a report by ${name}`, refusal(caller, "a caller") ?? 202, ask);
  }

  const scope = (client: PgPoolClient) =>
    client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 7168))", [
      JSON.stringify(["identity", "tnt_identity", "account", accounts.recovery]),
    ]);
  const held = report(bench, accounts.recovery, said("r-held"));
  await blocking(bench, scope, () =>
    same("of an account that is locked for long", 503, held, code("profile_report_unavailable")),
  );
  await blocking(bench, scope, async (release) => {
    const asked = same("of an account that is locked for a moment", 202, held, received);
    await waiting(bench);
    await release();
    await asked;
  });
}

/** Many of one account at once are one report, and all of them are received. */
export async function pressed(bench: Bench) {
  const { compare } = bench;
  const before = await events(bench);
  const asks = Array.from({ length: 12 }, (_, n) =>
    report(bench, account["without a type"], { ...said("r-many"), attemptId: keyOf(`r-m${n}`) }),
  );
  await atOnce(bench, "many reports of one account", [202, 503], asks);
  for (const ask of asks) await compare.alone("many reports, after all", "native", ask, "front", 202);
  const made = (await events(bench)) - before;
  compare.note("many reports of one account", made === 1 ? null : `stored ${made}`);
}
