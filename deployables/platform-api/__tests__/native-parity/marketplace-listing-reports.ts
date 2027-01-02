import { createHash } from "node:crypto";
import { resolveRolePermissions } from "@chase-sets/auth-context";
import type { Bench } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import type { Answers, Ask, Door } from "./compare";
import { sides, type Side } from "./databases";
import type { Told } from "./marketplace-histories";
import { most } from "./marketplace-limits";
import {
  appending,
  behind,
  elsewhere,
  listed,
  listingsStored,
  locking,
  onSale,
  pausedFor,
  refreshed,
  requests,
  seller,
  withdrawn,
} from "./marketplace-listing-changes";
import { everywhere, inForce } from "./marketplace-offer-changes";
import { all } from "./marketplace-reads";
import { moved, soon } from "./marketplace-review-races";
import { broken, put } from "./marketplace-review-states";
import { align, attempt, context, doors, refused, says, storing, tell, whyNot } from "./marketplace-review-told";
import { listing, type Row } from "./marketplace-words";
import * as strikes from "./marketplace-strikes";
import { slowly } from "./slow-commits";
import { ago, day, hour } from "./times";

const [submitted, unlisted, completed] = [
  "marketplace.report.submitted",
  "marketplace.listing.auto-unlisted",
  "marketplace.mutation-attempt.completed",
] as const;
const [invalid, notFound, twice, incomplete] = [
  "Report reason is invalid.",
  "Listing not found.",
  "report_already_submitted",
  "history_incomplete",
] as const;
const conflict = { status: 409 } as const;
const policyKey = "marketplace.listing-report-auto-unlist";

type Visitor = `anon_${string}`;
/** An agent of an account that is only here. */
type Agent = `Bearer ${string}`;
type By = CallerName | Visitor | Agent;
const named = "x-marketplace-anonymous-report-id";
let visitors = 0;
/** What a page calls somebody who is not signed in. Nobody else may read it. */
const secret = "anon_parity_";
const visitor = (): Visitor => `${secret}${String((visitors += 1)).padStart(4, "0")}`;
const isVisitor = (by: By): by is Visitor => by.startsWith("anon_");
const isAgent = (by: By): by is Agent => by.startsWith("Bearer ");
/** Only accounts are counted, and whoever checks out without one is a visitor. */
const counts = (by: By) => !isVisitor(by) && by !== "checkout guest";

let addresses = 0;
/** Visitors are limited by where they send from, so each request comes from somewhere else. */
const anywhere = () => `2001:db8:5e11::${(addresses += 1).toString(16)}`;
const calling = (ask: Ask, name: string, from = anywhere()): Ask => ({
  ...ask,
  headers: { ...ask.headers, [named]: name, "x-forwarded-for": from },
});
const report = ({ at }: Bench, one: string, body: unknown, by: By = "owner", from?: string): Ask => {
  const request = { method: "POST", ...(body === undefined ? {} : { body }) };
  const path = `/listings/${one}/report`;
  if (isVisitor(by)) return calling(at(path, "nobody", request), by, from);
  if (isAgent(by)) return at(path, "nobody", { ...request, headers: { authorization: by } });
  return at(path, by, { ...request, headers: { "x-forwarded-for": from ?? anywhere() } });
};

let joined = 0;
/** So many accounts that reported nothing yet, each with an agent that asks for it. */
async function members({ databases }: Bench, many: number) {
  const made: { account: string; by: Agent }[] = [];
  while (made.length < many) {
    const n = 500 + (joined += 1);
    const [account, user, secret] = [id("acc", n), id("usr", n), `ucp_at_reporter_${n}`];
    const own = { user_id: user, account_id: account, status: "active" };
    for (const side of sides) {
      const auth = databases.on(side, "auth");
      await insert(auth, "auth_identity_accounts", {
        account_id: account,
        name: `reporter-${n}`,
        display_name: `Reporter ${n}`,
        account_type: "personal",
        status: "active",
      });
      await insert(auth, "auth_identity_user_memberships", {
        ...own,
        membership_id: id("mbr", n),
        role_key: "owner",
        role_permissions: resolveRolePermissions("owner"),
      });
      await insert(databases.on(side, "identity"), "identity_linked_platform_authorizations", {
        ...own,
        authorization_id: id("upa", n),
        platform_profile_url: "https://agent.example.test/profile",
        client_id: "parity-reporter",
        scopes: ["account:read"],
        access_token_hash: createHash("sha256").update(secret).digest("hex"),
        access_token_expires_at: "2099-01-01T00:00:00.000Z",
        granted_at: "2026-12-01T00:00:00.000Z",
      });
    }
    made.push({ account, by: `Bearer ${secret}` });
  }
  return made;
}
/** One of them. */
const member = async (bench: Bench) => (await members(bench, 1))[0]!;
const concern = (more: Row = {}): Row => ({
  attemptId: attempt(),
  reason: "counterfeit-concern",
  details: "The print is wrong.",
  sourceRoutePath: "/listings/of-a-card",
  ...more,
});

/** A report that is taken, what it comes to, and how many events are stored of it. */
async function taken(bench: Bench, name: string, count: number, ask: Ask, right: Row, door: Door = "front") {
  const answers = await storing(bench, name, count, () => bench.compare.same(name, 201, ask, { door }));
  says(bench, name, answers, { status: "submitted", targetType: "listing", version: 1, ...right });
  return answers;
}
/** Reports of a listing that are too few, one of each of these. */
async function few(bench: Bench, one: string, reporters: readonly By[], before = 0) {
  let reportCount = before;
  for (const [n, by] of reporters.entries()) {
    if (counts(by)) reportCount += 1;
    const right = { targetId: one, reportCount, autoUnlisted: false };
    await taken(bench, `report ${before + n + 1} of ${one}`, 2, report(bench, one, concern(), by), right);
  }
}
/** The same request again, at either host, is told what the first was. */
async function again(bench: Bench, name: string, first: Answers, ask: Ask) {
  await storing(bench, `${name}, again`, 0, async () => {
    for (const door of ["front", "back"] as const) {
      const { native } = await bench.compare.same(`${name}, again, ${door}`, 201, ask, { door });
      bench.compare.note(`${name}, again, ${door}`, native.text === first.native.text ? null : "is another one");
    }
  });
}
const tellListing = (bench: Bench, one: string, version: number, told: readonly Told[]) =>
  tell(
    bench,
    `marketplace.listing-${one}`,
    told.map(([kind, payload]) => [`marketplace.listing.${kind}`, payload] as const),
    version,
  );

/** Whoever is not known is asked what the page calls them. */
export async function reportCallers(bench: Bench) {
  const { compare, fixture } = bench;
  const one = await listed(bench);
  await storing(bench, "reports nobody answers for", 0, async () => {
    for (const [caller, { may }] of Object.entries(fixture.callers)) {
      const by = caller as CallerName;
      const ask = report(bench, one, concern({ reason: "none" }), by);
      if (may === null) await refused(bench, `nobody named, as ${by}`, "reporter_required", ask);
      else await refused(bench, `an account as ${by}`, invalid, ask);
      await refused(bench, `a visitor as ${by}`, invalid, calling(ask, visitor()));
    }
    for (const name of ["", " ", "anon", "anon_", "Anon_1", "visitor_1", "x anon_1"]) {
      const ask = calling(report(bench, one, "{", "nobody"), name);
      await refused(bench, `somebody called ${JSON.stringify(name)}`, "reporter_required", ask);
    }
  });
  await bench.sync();
  await compare.same("the listing nobody reported", 200, bench.at(`${all}/${one}`, seller));
}

/** Nothing is stored for what cannot be, and what is wrong first is told first. */
export async function reportRefusals(bench: Bench) {
  const one = await listed(bench, [onSale]);
  const long = "Report details must be 1000 characters or fewer.";
  const badId = "That listing ID isn't valid. Open the listing and try again.";
  const tooLong = { details: "a".repeat(1_001) };
  for (const by of ["owner", "checkout guest", visitor()] as const) {
    const who = isVisitor(by) ? "a visitor" : by;
    await storing(bench, `reports of ${who} that are refused`, 0, async () => {
      for (const body of [undefined, "", "{", "[]", '"other"', "7", "null", '{"reason":"other"']) {
        const ask = report(bench, one, body, by);
        await refused(bench, `${who} sends ${JSON.stringify(body)}`, whyNot(body, invalid), ask);
      }
      for (const reason of [
        undefined,
        null,
        "",
        "Other",
        "spam-or-manipulation",
        ["other", "other"],
        { other: 1 },
        7,
      ]) {
        const ask = report(bench, one, concern({ reason, attemptId: "" }), by);
        await refused(bench, `${who} reports for ${JSON.stringify(reason)}`, invalid, ask);
      }
      for (const target of ["lst%201", "a%2Fb", "%F0%9F%90%89", "o".repeat(1_025)]) {
        const name = `${who} reports ${target.slice(0, 9)}`;
        await refused(bench, name, badId, report(bench, target, concern(tooLong), by));
        const nameless = report(bench, target, concern({ attemptId: "" }), by);
        await refused(bench, `${name} without a name`, "invalid_attempt", nameless);
      }
      for (const target of [listing(999), `${one}x`, one.toLowerCase()])
        await refused(bench, `${who} reports ${target}`, notFound, report(bench, target, concern(tooLong), by));
      for (const [name, reason, more] of [
        ["without a name", "invalid_attempt", { attemptId: undefined }],
        ["with a short name", "invalid_attempt", { attemptId: "short", ...tooLong }],
        ["that is too long", long, tooLong],
        // A dragon is two of the units that are counted.
        ["of too many dragons", long, { details: ` ${"\u{1f409}".repeat(501)}` }],
        ["from nowhere", "Source route path is required.", { sourceRoutePath: " \t" }],
        ["that is too long, from nowhere", long, { ...tooLong, sourceRoutePath: "" }],
      ] as const)
        await refused(bench, `${who} sends one ${name}`, reason, report(bench, one, concern(more), by));
    });
  }
  const own = report(bench, one, concern(tooLong), seller);
  await refused(bench, "one's own listing", "Sellers cannot report their own listing.", own);
}

/** Each account and each visitor reports a listing once, whichever host they ask. */
export async function reportsMade(bench: Bench) {
  const { at, compare } = bench;
  for (const [n, reason] of [
    "counterfeit-concern",
    "stolen-photos",
    "prohibited-item",
    "pricing-scam",
    "other",
  ].entries()) {
    const [here, there] = doors[n % 2]!;
    const one = await listed(bench, [onSale]);
    for (const [who, by] of (["owner", visitor(), "checkout guest"] as const).entries()) {
      const body = concern({ reason: ` ${reason}\n`, details: n === 0 ? undefined : ` Reason ${n}.\t` });
      const name = `a report for ${reason}, ${here}, ${who}`;
      // Only the first of them is an account.
      const right = { targetId: one, reportCount: 1, threshold: 3, autoUnlisted: false };
      const first = await taken(bench, name, 2, report(bench, one, body, by), right, here);
      // Where it was sent from is not a part of what is asked for.
      await again(bench, name, first, report(bench, one, { ...body, reason, sourceRoutePath: undefined }, by));
      await storing(bench, `${name}, changed`, 0, async () => {
        for (const door of [there, here]) {
          for (const more of [{ details: "Other." }, { reason: n === 4 ? "stolen-photos" : "other" }]) {
            const other = report(bench, one, { ...body, ...more }, by);
            const what = `the name of ${name}, with ${JSON.stringify(more)}, ${door}`;
            await refused(bench, what, "attempt_conflict", other, { ...conflict, door });
          }
          const second = report(bench, one, { ...body, attemptId: attempt() }, by);
          await refused(bench, `a second after ${name}, ${door}`, twice, second, { ...conflict, door });
        }
      });
    }
  }

  // An account is known by its session alone, and a visitor by the name without the spaces around it.
  const one = await listed(bench);
  const body = concern();
  const first = await taken(bench, "a draft", 2, report(bench, one, body), { reportCount: 1 });
  await again(bench, "an account that is called something", first, calling(report(bench, one, body), visitor()));
  const by = visitor();
  const mine = concern({ reason: ["other"], details: 7, sourceRoutePath: 7 });
  const spaced = calling(report(bench, one, mine, "nobody"), ` \t${by} `);
  const second = await taken(bench, "a visitor with spaces", 2, spaced, { reportCount: 1 });
  await again(bench, "a visitor without spaces", second, report(bench, one, mine, by));
  const over = calling(report(bench, one, mine, "expired session"), by);
  await again(bench, "a visitor whose session is over", second, over);
  // One who checks out is known by what the page calls them, where it does.
  const guest = calling(report(bench, one, mine, "checkout guest"), by);
  await again(bench, "a visitor who checks out", second, guest);
  await few(bench, one, ["platform admin", "checkout guest", "recovery", "anon_1", "anon_caf\u00e9"], 1);
  await bench.sync();
  await compare.same("a draft that many reported", 200, at(`${all}/${one}`, seller));
}

/** Enough accounts take a listing off sale, each time it is on sale. */
export async function enoughReports(bench: Bench) {
  const { at, compare } = bench;
  const page = (one: string) => at(`${all}/${one}`, seller);
  for (const [here, there] of doors) {
    const one = await listed(bench, [onSale]);
    const of = (name: string) => `${name}, ${here}`;
    const [second, third, fourth] = await members(bench, 3);
    const firstly = report(bench, one, concern());
    const first = await taken(bench, of("the first"), 2, firstly, { reportCount: 1, autoUnlisted: false }, there);
    // Any number of visitors are not enough.
    await few(bench, one, [visitor(), second!.by, visitor(), "checkout guest", visitor()], 1);
    const lastly = report(bench, one, concern(), third!.by);
    const last = await taken(bench, of("the last"), 3, lastly, { reportCount: 3, autoUnlisted: true }, here);
    await again(bench, of("the last"), last, lastly);
    await few(bench, one, [fourth!.by, visitor()], 3);
    await bench.sync();
    await compare.same(of("a listing that went off sale"), 200, page(one));

    // Its seller puts it on sale again, and what was reported before is not enough by itself.
    await tellListing(bench, one, 3, [onSale]);
    await again(bench, of("the last after that"), last, lastly);
    await again(bench, of("the first after that"), first, firstly);
    await few(bench, one, [visitor()], 4);
    const anew = report(bench, one, concern(), "recovery");
    await taken(bench, of("one after that"), 3, anew, { reportCount: 5, autoUnlisted: true }, there);
    await bench.sync();
    await compare.same(of("a listing that went off sale twice"), 200, page(one));
  }

  // What is not on sale does not go off sale.
  const paused = [onSale, pausedFor("seller")];
  for (const [name, told, change] of [
    ["a draft", [], {}],
    ["one for a channel", [], elsewhere],
    ["one that is paused", paused, {}],
    ["one that is sold out", [onSale, pausedFor("quantity-sold")], {}],
    ["one that is gone", [onSale, withdrawn], {}],
  ] as const satisfies readonly (readonly [string, readonly Told[], Row])[]) {
    const one = await listed(bench, told, change);
    await few(bench, one, ["owner", "recovery", "platform admin", visitor()]);
    if (told !== paused) continue;
    await tellListing(bench, one, 3, [onSale]);
    const next = report(bench, one, concern(), (await member(bench)).by);
    await taken(bench, `${name}, on sale again`, 3, next, { reportCount: 4, autoUnlisted: true });
  }
  await bench.sync();
}

let olds = 0;
/** A report as it was stored before reporters had fingerprints and attempts had names. */
const older = (bench: Bench, one: string, key: string, submittedAt: unknown, more: Row = {}, stream = key) => {
  const payload = {
    reportId: id("rpt", (olds += 1)),
    targetType: "listing",
    targetId: one,
    reporterKind: key.startsWith("account:") ? "account" : "visitor",
    reporterKey: key,
    submittedAt,
    ...more,
  };
  return tell(bench, `marketplace.report-listing-${one}-${stream}`, [[submitted, payload]]);
};
const since = (length: number) => ago(length).replace(/\d{3}Z$/u, "Z");

/** Reports count for so many days, those from before attempts had names among them. */
export async function olderReports(bench: Bench) {
  const one = await listed(bench, [onSale]);
  const [mine, other, nobody] = [await member(bench), await member(bench), visitor()];
  await older(bench, one, `account:${mine.account}`, since(7 * day - hour));
  // One that is told twice counts once.
  await older(bench, one, `account:${mine.account}`, since(day), {}, "twice");
  await older(bench, one, `account:${other.account}`, since(7 * day + hour));
  await older(bench, one, "account:no_time", "yesterday");
  await older(bench, one, "account:a_number", 7);
  await older(bench, one, "account:a_review", since(day), { targetType: "review" });
  await older(bench, one, "account:another", since(day), { targetId: listing(999) });
  // What a visitor reported is not counted, and so is not looked at either.
  await older(bench, one, `visitor:${nobody}`, since(day));
  await older(bench, one, "visitor:no_id", since(day), { reportId: 7 });
  for (const door of ["front", "back"] as const)
    for (const by of [mine.by, other.by, nobody]) {
      const ask = report(bench, one, concern(), by);
      await refused(bench, `one more after an old one, ${door}`, twice, ask, { ...conflict, door });
    }
  await few(bench, one, [(await member(bench)).by], 1);
  // An account that reported it before is the same one.
  await older(bench, one, `account:${accounts.recovery}`, since(hour));
  const second = report(bench, one, concern({ details: "a".repeat(1_001) }), "recovery");
  await refused(bench, "an account after its old one", twice, second, conflict);
  await taken(bench, "one after old ones", 3, report(bench, one, concern()), { reportCount: 4, autoUnlisted: true });

  // Those from before it was on sale are enough only together with a new one.
  const early = await listed(bench, [onSale]);
  for (const n of [1, 2, 3]) await older(bench, early, `account:${n}`, since(hour));
  await few(bench, early, [visitor()], 3);
  const right = { reportCount: 4, autoUnlisted: true };
  await taken(bench, "one after enough old ones", 3, report(bench, early, concern()), right);
  // It goes off sale for the first with which there were enough since it was on sale.
  const late = await listed(bench, [onSale]);
  // Its kind alone says that one is an account.
  for (const key of ["account:1", "account:2", "account:3", "visitor:4"])
    await older(bench, late, key, "2099-01-01T00:00:00.000Z", { reporterKind: "account" });
  const next = report(bench, late, concern());
  await taken(bench, "one after enough that count already", 3, next, { reportCount: 5, autoUnlisted: false });

  // One nobody can count holds up those after it, which are kept.
  for (const [name, key, value] of [
    ["an id", "reportId", 7],
    ["a reporter", "reporterKey", null],
  ] as const) {
    const held = await listed(bench, [onSale]);
    const own = `account:${held}`;
    await older(bench, held, own, since(day), { [key]: value });
    const ask = report(bench, held, concern());
    for (const [n, door] of (["front", "back"] as const).entries())
      await storing(bench, `one after one without ${name}, ${door}`, 1 - n, () =>
        refused(bench, `one after one without ${name}, ${door}`, incomplete, ask, { status: 503, door }),
      );
    await align(bench);
    const right = JSON.stringify(key === "reportId" ? id("rpt", (olds += 1)) : own);
    const repair = `UPDATE event_store_events SET ${put(key, right)} WHERE stream_id = $1`;
    await everywhere(bench, repair, [`marketplace.report-listing-${held}-${own}`]);
    await taken(bench, `the same with ${name}`, 1, ask, { reportCount: 2, autoUnlisted: false });
  }
  await bench.sync();
  await bench.compare.same("a listing with old reports", 200, bench.at(`${all}/${one}`, seller));
}

/** The policy in force says how many are enough, and for how long they count. */
export async function otherNumbers(bench: Bench) {
  const numbers = (distinctReporterThreshold: unknown, windowDays: unknown): Row => ({
    distinctReporterThreshold,
    windowDays,
  });
  await inForce(bench, policyKey, numbers(2, 1));
  const one = await listed(bench, [onSale]);
  await older(bench, one, "account:1", since(day + hour));
  const first = { reportCount: 1, threshold: 2, autoUnlisted: false };
  await taken(bench, "the first of two", 2, report(bench, one, concern(), "recovery"), first);
  const last = { reportCount: 2, threshold: 2, autoUnlisted: true };
  await taken(bench, "the second of two", 3, report(bench, one, concern()), last);

  await inForce(bench, policyKey, numbers(4, 90));
  const other = await listed(bench, [onSale]);
  await older(bench, other, "account:1", since(89 * day));
  await older(bench, other, "account:2", since(91 * day));
  await few(bench, other, ["recovery", "platform admin", visitor()], 1);
  const fourth = { reportCount: 4, threshold: 4, autoUnlisted: true };
  await taken(bench, "the fourth of four", 3, report(bench, other, concern()), fourth);

  // A report is kept while nobody can say how many are enough.
  const kept = await listed(bench, [onSale]);
  const ask = report(bench, kept, concern());
  for (const [n, value] of [
    numbers(1, 7),
    numbers(101, 7),
    numbers(3, 0),
    numbers(3, 91),
    numbers(2.5, 7),
    numbers("3", 7),
    { distinctReporterThreshold: 3 },
    { ...numbers(3, 7), more: 1 },
    [],
  ].entries()) {
    await inForce(bench, policyKey, value);
    const name = `a report by ${JSON.stringify(value)}`;
    await storing(bench, name, n === 0 ? 1 : 0, () => bench.compare.same(name, 500, ask));
    await align(bench);
  }
  await inForce(bench, policyKey, null);
  await taken(bench, "the report by the usual numbers", 1, ask, { reportCount: 1, threshold: 3 });
  await bench.sync();
}

/** Requests that rest on what a listing is are settled before it goes off sale, and not before. */
export async function reportsDecidedOn(bench: Bench) {
  const { compare } = bench;
  const { both, outcome } = await requests(bench);
  for (const [here, there] of doors) {
    const one = await listed(bench, [onSale]);
    const request = `a request before reports, ${here}`;
    for (const open of await both(one, request)) await open();
    await few(bench, one, ["owner", "recovery"]);
    await outcome(request, "OPEN");
    await taken(
      bench,
      `enough after a request, ${here}`,
      3,
      report(bench, one, concern(), "platform admin"),
      enough,
      here,
    );
    await outcome(request, "ABORTED");

    const other = await listed(bench, [onSale]);
    const lost = `a request whose end is not known, ${here}`;
    const opening = await both(other, lost);
    await few(bench, other, ["owner", "recovery"]);
    const ask = report(bench, other, concern(), "platform admin");
    for (const [n, door] of [here, there].entries())
      await storing(bench, `enough before ${lost}, ${door}`, 1 - n, () =>
        compare.same(`enough before ${lost}, ${door}`, 500, ask, { door }),
      );
    await align(bench);
    for (const open of opening) await open();
    await taken(bench, `enough after ${lost}`, 2, ask, enough, there);
    await outcome(lost, "ABORTED");
  }
  await bench.sync();
}

/** What a report, its attempt and its listing say, changed so that no command wrote it. */
export async function reportsDamaged(bench: Bench) {
  const { compare } = bench;
  for (const by of ["owner", visitor()] as const) {
    const who = isVisitor(by) ? "a visitor" : by;
    const one = await listed(bench, [onSale]);
    const ask = report(bench, one, concern(), by);
    const first = await taken(bench, `a report of ${who} before the damage`, 2, ask, {
      reportCount: counts(by) ? 1 : 0,
    });
    const later = report(bench, one, concern(), by);
    for (const [name, set, second] of [
      ["says more", "payload = payload || '{\"more\": 1}'", incomplete],
      ["has another reason", put("reason", '"other"'), incomplete],
      ["has a reason of no listing", put("reason", '"spam-or-manipulation"'), incomplete],
      ["is of a review", put("targetType", '"review"'), incomplete],
      ["is of another listing", put("targetId", `"${listing(1)}"`), incomplete],
      ["is of another reporter", put("reporterKey", '"visitor:1"'), incomplete],
      // Whether a visitor has an account or a user is looked at only for the attempt that made the report.
      [
        "is of another account",
        put("reporterAccountId", isVisitor(by) ? '"acc_1"' : "null"),
        isVisitor(by) ? twice : incomplete,
      ],
      ...(isVisitor(by) ? ([["is of a user", put("reporterUserId", '"usr_1"'), twice]] as const) : []),
      ["was stored by another", "for_account_id = 'acc_1'", incomplete],
      ["has no time", put("submittedAt", '"yesterday"'), incomplete],
      ["has no source", put("sourceRoutePath", '""'), incomplete],
      ["does not say what it is of", "payload = payload - 'recovery'", incomplete],
      ["has no hash", put("recovery,attemptKeyFingerprint", '"0"'), incomplete],
      ["is of another attempt", put("recovery,attemptKeyFingerprint", `"${"0".repeat(64)}"`), twice],
    ] as const)
      await broken(bench, submitted, set, async () => {
        for (const door of ["front", "back"] as const) {
          const unread = { status: 503, door };
          await refused(bench, `a report of ${who} that ${name}, ${door}`, incomplete, ask, unread);
          const how = second === twice ? { ...conflict, door } : unread;
          await refused(bench, `a second to one of ${who} that ${name}, ${door}`, second, later, how);
        }
      });
    for (const [name, set] of [
      ["came to fewer than none", put("result,reportCount", "-1")],
      ["was enough for nobody", put("result,threshold", "0")],
      ["may have been enough", put("result,autoUnlisted", '"yes"')],
      ["does not say how many there were", "payload = payload #- '{result,reportCount}'"],
      ["says more", put("result,more", "1")],
      ["made another report", put("result,reportId", '"rpt_1"')],
      ["is of another account", "for_account_id = 'acc_1'"],
    ] as const)
      await broken(bench, completed, set, async () => {
        for (const door of ["front", "back"] as const) {
          const what = `an attempt of ${who} that ${name}, ${door}`;
          await refused(bench, what, incomplete, ask, { status: 503, door });
        }
      });
    await again(bench, `a report of ${who} with nothing wrong`, first, ask);
    const parked = "event_type = 'marketplace.listing.parked'";
    await broken(bench, "marketplace.listing.published", parked, async () => {
      const name = `${who} and an event nobody writes`;
      const next = report(bench, one, concern(), visitor());
      await storing(bench, name, 0, () => compare.same(name, 500, next));
    });
  }
  await align(bench);
  await bench.sync();
}

/** A listing that one more report takes off sale. */
async function almost(bench: Bench) {
  const one = await listed(bench, [onSale]);
  await few(bench, one, ["owner", "recovery"]);
  return [one, report(bench, one, concern(), "platform admin")] as const;
}
const enough = { reportCount: 3, autoUnlisted: true };

/** Somebody else changes a listing while enough reports take it off sale. */
export async function reportsHeldUp(bench: Bench) {
  const [one, ask] = await almost(bench);
  await behind(bench, "enough behind somebody else", appending(bench, one, 2, refreshed), 201, 4, ask);
  await taken(bench, "enough behind somebody else, again", 0, ask, enough, "back");
  const [waited, wait] = await almost(bench);
  await behind(bench, "enough that wait for a moment", locking(waited), 201, 3, wait);
  // It is off sale by then, whoever took it.
  const [gone, none] = await almost(bench);
  await behind(bench, "enough behind its end", appending(bench, gone, 2, withdrawn), 201, 3, none);
  const right = { reportCount: 3, autoUnlisted: false };
  await taken(bench, "enough behind its end, again", 0, none, right, "back");
  await bench.sync();
}

/** Nobody knows in time whether enough reports took the listing off sale. The same report does the rest. */
export async function reportsUnanswered(bench: Bench) {
  const [, ask] = await almost(bench);
  const name = "enough without an answer";
  await slowly(bench, context, unlisted, async () => {
    await bench.compare.same(name, 500, ask);
  });
  await align(bench);
  await taken(bench, `${name}, again`, 1, ask, enough, "back");
  await bench.sync();
}

/** The next send after a death at a commit does here what the other side did at once, and so names what it stored. */
async function late(bench: Bench, name: string, count: number, ask: Ask): Promise<Answers> {
  const { compare } = bench;
  const typescript = await compare.alone(name, "typescript", ask, "front", 201);
  const native = await storing(bench, name, count, () => compare.alone(name, "native", ask, "front", 201));
  const answers = { typescript, native };
  says(bench, name, answers, { status: "submitted", targetType: "listing", version: 1, ...enough });
  for (const kind of [unlisted, completed]) await moved(bench, name, kind);
  return answers;
}

/** The host dies at each thing that is stored, or a caller leaves, and the next send does the rest. */
export async function reportsBroken(bench: Bench) {
  const { compare } = bench;
  const of = 201;
  for (const [kind, left] of [
    [submitted, 3],
    [unlisted, 2],
    [completed, 1],
  ] as const)
    for (const [n, death] of strikes.deaths(kind).entries()) {
      const [, ask] = await almost(bench);
      await strikes.dies(bench, death, ask, 500, of);
      const name = `a report after a death at ${death[0]} of ${kind}`;
      const rest = left - n;
      const first = await (n === 1 && rest > 0 ? late(bench, name, rest, ask) : taken(bench, name, rest, ask, enough));
      await align(bench);
      await again(bench, name, first, ask);
    }

  // It was on sale anew before the next send, which still counts for its own reporter.
  const [one, ask] = await almost(bench);
  await strikes.dies(bench, strikes.deaths(unlisted)[0], ask, 500, of);
  await tellListing(bench, one, 2, [pausedFor("seller"), onSale]);
  await taken(bench, "a report from before it was on sale", 2, ask, enough, "back");
  await align(bench);

  // Whoever reports it next ends what enough accounts began, a visitor too.
  const [begun, third] = await almost(bench);
  await strikes.dies(bench, strikes.deaths(unlisted)[0], third, 500, of);
  const visit = report(bench, begun, concern(), visitor());
  await taken(bench, "a visitor after enough accounts", 3, visit, { reportCount: 3, autoUnlisted: false });
  await taken(bench, "the account whose report was enough", 1, third, enough, "back");
  await align(bench);

  const [, left] = await almost(bench);
  await strikes.leaves(bench, strikes.deaths(submitted)[0][1], left, 3, of);
  await storing(bench, "the report of a caller who left", 0, () =>
    compare.same("the report of a caller who left", 201, left, { door: "back" }),
  );
  await bench.sync();
}

/** Everything stored on both sides, and nowhere what a page calls a visitor. */
export async function reportsStored(bench: Bench) {
  const { compare, databases, hosts } = bench;
  await listingsStored(bench, null, "/listings/{id}/report");
  for (const [name, text] of [
    ["the logs", hosts.logs()],
    ["what was exported", hosts.exported()],
  ] as const)
    compare.note(name, text.includes(secret) ? "name a visitor" : null);
  const { rows } = await databases.on("native", context).query(
    `SELECT FROM event_store_events row
      WHERE to_jsonb(row)::text LIKE '%${secret}%' AND payload->'recovery' IS NOT NULL`,
  );
  compare.note("a visitor's name", rows.length === 0 ? null : `is stored in ${rows.length} events`);
}

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function reportRaces(bench: Bench) {
  const { compare } = bench;
  const crowd = (name: string, allowed: readonly number[], ask: (n: number) => Ask, count: (done: number) => number) =>
    strikes.crowd(bench, name, allowed, strikes.times(ask), count);
  for (let round = 0; round < 3; round += 1) {
    const one = await listed(bench, [onSale]);
    const [same, by] = [report(bench, one, concern(), visitor()), visitor()];
    const answers = await crowd(
      "one report many times",
      [201],
      () => same,
      () => 2,
    );
    compare.note("one report", new Set(answers.map(({ text }) => text)).size === 1 ? null : "is told as many");
    const more = () => report(bench, one, concern(), by);
    await crowd("many reports of one visitor", [201, 409], more, () => 2);
    const others = () => report(bench, one, concern(), visitor());
    await crowd("many visitors", [201], others, (done) => 2 * done);
    const crew = await members(bench, strikes.crowded);
    const each = (n: number) => report(bench, one, concern(), crew[n]!.by);
    const many = await crowd("many accounts", [201], each, (done) => 2 * done + 1);
    const sources = many.filter(({ json }) => json<Row>().autoUnlisted === true).length;
    compare.note("who took it off sale", sources <= 1 ? null : `are ${sources}`);
  }
  await strikes.gaps(bench, 1);
  await bench.sync();
}

/** As many come from an address as from an account, and no more, whatever its visitors are called. */
export async function reportsLimited(bench: Bench) {
  const { compare } = bench;
  const [by, from] = [visitor(), anywhere()];
  const nothing = (who: By, body: unknown = {}, address = from) => report(bench, listing(999), body, who, address);
  const passed: Record<Side, number> = { typescript: 0, native: 0 };
  for (let sent = 0; sent <= most.reported; sent += 20)
    for (const answers of await Promise.all(Array.from({ length: 20 }, () => compare.ask(nothing(visitor())))))
      for (const side of ["typescript", "native"] as const) passed[side] += answers[side].status === 429 ? 0 : 1;
  for (const [side, sent] of Object.entries(passed))
    compare.note(`how many an address may send, ${side}`, sent === most.reported ? null : `is ${sent}`);
  for (const [name, ask] of [
    ["one of too many", nothing(by)],
    ["one that cannot be read, of too many", nothing(by, "{")],
    ["one of too many behind a proxy", nothing(by, {}, ` ${from} , 10.0.0.1`)],
    ["one of too many of a guest", nothing("checkout guest")],
  ] as const)
    await compare.same(name, 429, ask, { told: soon });
  await storing(bench, "those who may still send", 0, async () => {
    await refused(bench, "one from somewhere else", invalid, nothing(by, {}, anywhere()));
    await refused(bench, "one of an account", invalid, nothing("viewer"));
  });
}
