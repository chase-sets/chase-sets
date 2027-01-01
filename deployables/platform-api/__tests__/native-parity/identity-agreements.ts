import { publicPolicyPublicationRecords as published } from "@chase-sets/public-docs";
import type { Bench } from "./bench";
import { accounts, id, refusal, type CallerName } from "./callers";
import { readable, type Ask, type Door } from "./compare";
import { agreed as terms, enforce, staff, text, texts, told, type Text } from "./identity-administration";
import { recorded } from "./identity-consents";
import { managingAgent } from "./identity-fixtures";
import { crowded, deaths, writesIn } from "./writes";

const path = "/consents/agreements";
const { dies, crowd } = writesIn("identity");
const [ofService, privacy, seller, payments] = texts;
const forAccount: readonly Text[] = [seller, payments];

const changed = { code: "agreement_changed" };
const forbidden = { code: "agreement_forbidden" };
const notByAgent = { code: "agreement_agent" };
const notByGuest = { code: "agreement_guest" };
const required = { code: "agreement_required" };
const unavailable = { code: "agreements_unavailable" };

type Shown = Readonly<{
  policyKey: string;
  version: string;
  contentFingerprint: string;
  revision: string;
  accepted: boolean;
  otherAccount: boolean;
  canAccept: boolean;
}>;
type Page = Readonly<{ agreements: readonly Shown[] }>;
/** What somebody sees who may agree to all of them, and has agreed to none. */
const open = { [ofService]: "open", [privacy]: "open", [seller]: "open", [payments]: "open" } as const;

/** What both sides show a caller, in this order. It gives what is shown of one of them. */
async function shown(
  bench: Bench,
  name: string,
  caller: CallerName,
  wanted: Readonly<Partial<Record<Text, string>>>,
  door: Door = "front",
) {
  const native = await told(bench, name, 200, bench.at(path, caller), { door });
  const { agreements } = native.json<Page>();
  const states = agreements.map(({ policyKey, accepted, otherAccount, canAccept, version, contentFingerprint }) => {
    const is = accepted ? "agreed" : otherAccount ? "elsewhere" : canAccept ? "open" : "not theirs";
    const now = published[policyKey as Text];
    const isNow = version === now.version && contentFingerprint === now.contentFingerprint;
    return [policyKey, isNow ? is : "another text"];
  });
  const [found, expected] = [JSON.stringify(states), JSON.stringify(Object.entries(wanted))];
  bench.compare.note(name, found === expected ? null : `shows ${found}, not ${expected}`);
  return (one: Text) => {
    const text = agreements.find(({ policyKey }) => policyKey === one);
    if (text === undefined) throw new Error(`${name}: the ${one} is not shown`);
    return text;
  };
}

/** What the page sends for a text it showed. */
const agree = (
  { at }: Bench,
  { policyKey, version, contentFingerprint, revision }: Shown,
  caller: CallerName = "owner",
  change: object = {},
): Ask =>
  at(`${path}/accept`, caller, {
    method: "POST",
    body: { policyKey, version, contentFingerprint, revision, accepted: true, ...change },
  });
const plain = ({ at }: Bench, body: unknown, caller: CallerName = "owner") =>
  at(`${path}/accept`, caller, { method: "POST", body });
/** A text as it is published, which nobody was shown. */
const unseen = (one: Text): Shown => ({
  ...published[one],
  revision: `cns_0${"A".repeat(25)}`,
  accepted: false,
  otherAccount: false,
  canAccept: true,
});
const end = (bench: Bench, one: Text) =>
  told(bench, `the ${one} is not in force any more`, 200, text(bench, "deactivate", one, {}, staff), { events: 1 });

/** Nobody has to agree to anything before it is in force, or to another version than the one that is published. */
export async function notYet(bench: Bench) {
  // The last of them is in force in a version that is not published.
  for (const door of ["front", "back"] as const) {
    await told(bench, `while nobody can tell, ${door}`, 503, bench.at(path, "owner"), { ...unavailable, door });
    const ask = agree(bench, unseen(ofService));
    await told(bench, `agreeing while nobody can tell, ${door}`, 503, ask, { ...unavailable, door });
  }
  await end(bench, payments);
  for (const [name, caller] of Object.entries(bench.fixture.callers)) {
    const who = name as CallerName;
    if (caller.may === null) await told(bench, `nothing to agree to, for ${name}`, 401, bench.at(path, who));
    else await shown(bench, `nothing to agree to, for ${name}`, who, {});
  }
  for (const one of texts)
    await told(bench, `the ${one} before it is in force`, 409, agree(bench, unseen(one)), changed);
  await enforce(bench, privacy, "v1");
  await told(bench, "while another version is in force", 503, bench.at(path, "viewer"), unavailable);
  await end(bench, privacy);
  await enforce(bench, seller, published[seller].version);
  await shown(bench, "one text in force", "owner", { [seller]: "open" });
  await told(bench, "one that is not in force", 409, agree(bench, unseen(privacy)), changed);
  for (const one of [ofService, privacy, payments] as const) await enforce(bench, one, published[one].version);
}

/** What is sent that agrees to nothing, and who may agree to what. */
export async function refused(bench: Bench) {
  const page = await shown(bench, "all four in force", "owner", open);
  const one = page(ofService);
  for (const [name, body] of [
    ["no JSON", "{"],
    ["null", "null"],
    ["a list", []],
    ["nothing", {}],
    ["a box nobody checked", { ...one, accepted: false }],
    ["a box checked in words", { ...one, accepted: "true" }],
    ["no text", { ...one, policyKey: undefined, accepted: true }],
    ["a text nobody knows", { ...one, policyKey: "founders-offer-terms", accepted: true }],
    ["a list of texts", { ...one, policyKey: [ofService], accepted: true }],
  ] as const)
    await told(bench, `agreeing with ${name}`, 400, plain(bench, body), required);
  for (const [name, change] of [
    ["another version", { version: "v1" }],
    ["no version", { version: undefined }],
    ["another fingerprint", { contentFingerprint: page(privacy).contentFingerprint }],
    ["no fingerprint", { contentFingerprint: null }],
    ["another revision", { revision: page(privacy).revision }],
    ["a revision in small letters", { revision: one.revision.toLowerCase() }],
    ["no revision", { revision: undefined }],
  ] as const)
    await told(bench, `agreeing to ${name}`, 409, agree(bench, one, "owner", change), changed);

  for (const [name, caller] of Object.entries(bench.fixture.callers)) {
    const who = name as CallerName;
    const isSeen = caller.may !== null;
    const isAgent = name.includes("agent");
    const isOther = isAgent || name === "checkout guest";
    const manages = !isOther && refusal(caller, "accounts.manage") === null;
    const [own, theirs] = [isOther ? "not theirs" : "open", manages ? "open" : "not theirs"];
    const wanted = { [ofService]: own, [privacy]: own, [seller]: theirs, [payments]: theirs };
    if (isSeen) await shown(bench, `what ${name} has to agree to`, who, wanted);
    else await told(bench, `what ${name} has to agree to`, 401, bench.at(path, who));
    const [nothing, why] = !isSeen
      ? [401, {}]
      : isAgent
        ? [403, notByAgent]
        : isOther
          ? [403, notByGuest]
          : [400, required];
    await told(bench, `agreeing to nothing by ${name}`, nothing, plain(bench, {}, who), why);
    await told(bench, `agreeing with no JSON by ${name}`, nothing, plain(bench, "{", who), why);
    for (const one of texts) {
      const may = forAccount.includes(one) ? manages : !isOther;
      const ask = agree(bench, unseen(one), who);
      await told(bench, `the ${one}, which ${name} was not shown`, !isSeen ? 401 : may ? 409 : 403, ask);
    }
  }
}

/** Somebody agrees, sends the same page again, takes it back and agrees anew. */
export async function agreeing(bench: Bench) {
  const { compare } = bench;
  const first = await shown(bench, "before the owner agrees", "owner", open, "back");
  await told(bench, "the owner agrees", 201, agree(bench, first(ofService)), { events: 1 });
  for (const door of ["front", "back"] as const)
    await told(bench, `the same page at once, ${door}`, 200, agree(bench, first(ofService)), { door });
  await bench.sync();
  await told(bench, "the same page later", 200, agree(bench, first(ofService)));
  // Whoever has agreed is not asked what they were shown.
  const other = agree(bench, first(ofService), "owner by bearer", { revision: "cns_0" });
  await told(bench, "another page later", 200, other, { door: "back" });
  await told(bench, "another text later", 409, agree(bench, first(ofService), "owner", { version: "v1" }), changed);
  await shown(bench, "after the owner agreed", "owner", { ...open, [ofService]: "agreed" });
  const seen = { [ofService]: "agreed", [privacy]: "not theirs", [seller]: "not theirs", [payments]: "not theirs" };
  await shown(bench, "after the owner agreed, to an agent", managingAgent as CallerName, seen);
  await shown(bench, "after the owner agreed, to a colleague", "member by Google", open);

  const back = bench.at(`/consents/${first(ofService).revision}/withdraw`, "owner", { method: "POST" });
  await compare.same("the owner takes it back", 200, back);
  await told(bench, "the same page before anybody read of that", 200, agree(bench, first(ofService)));
  await bench.sync();
  await told(bench, "the page from before it was taken back", 409, agree(bench, first(ofService)), changed);
  const second = await shown(bench, "after it was taken back", "owner", open);
  const isAnother = second(ofService).revision !== first(ofService).revision;
  compare.note("after it was taken back", isAnother ? null : "names the one that was taken back");
  await told(bench, "the owner agrees anew", 201, agree(bench, second(ofService)), { events: 1, door: "back" });
  await told(bench, "the owner agrees anew, twice", 200, agree(bench, second(ofService)));

  // For the account it counts whoever of those who manage it says so.
  const google = "member by Google" as const;
  const colleague = await shown(bench, "what a colleague sees", google, open);
  await told(bench, "a colleague for the account", 201, agree(bench, colleague(payments), google), { events: 1 });
  await told(bench, "the owner for the account", 201, agree(bench, second(seller)), { events: 1 });
  await told(bench, "the colleague says the same", 200, agree(bench, colleague(seller), google), { door: "back" });
  await bench.sync();
  const all = { [ofService]: "agreed", [privacy]: "open", [seller]: "agreed", [payments]: "agreed" };
  const last = await shown(bench, "what is left for the owner", "owner", all);
  await told(bench, "what a colleague agreed to already", 200, agree(bench, colleague(payments)));
  await told(bench, "the owner agrees to the last", 201, agree(bench, last(privacy)), { events: 1 });
  await bench.sync();
  await shown(bench, "nothing is left for the owner", "owner", { ...all, [privacy]: "agreed" }, "back");

  // An older version counts no more, also where its time is still to come, and the terms count for the account they were
  // agreed to in.
  const manager = id("usr", 7);
  const { version } = published[ofService];
  await recorded(bench, id("cns", 810), {
    user: manager,
    policy: privacy,
    version: "v2",
    at: "2028-01-01T00:00:00.000Z",
  });
  await recorded(bench, id("cns", 811), { user: manager, account: accounts.stranger, policy: ofService, version });
  await bench.sync();
  const theirs = { ...all, [ofService]: "elsewhere" };
  const here = await shown(bench, "who agreed to an older text, and elsewhere", "manager", theirs);
  for (const one of [ofService, privacy] as const)
    await told(bench, `the ${one}, in this account`, 201, agree(bench, here(one), "manager"), { events: 1 });
  await bench.sync();
  await shown(bench, "who agreed in this account after all", "manager", { ...all, [privacy]: "agreed" });

  // It is over once the text is, and counts again with it.
  await end(bench, privacy);
  const rest = { [ofService]: "agreed", [seller]: "agreed", [payments]: "agreed" };
  await shown(bench, "without a text that is over", "owner", rest);
  await told(bench, "a text that is over", 409, agree(bench, last(privacy)), changed);
  await enforce(bench, privacy, published[privacy].version);
  await shown(bench, "with the text again", "owner", { ...all, [privacy]: "agreed" });
}

/** What somebody agrees to counts for them alone, and in one account. What they do in another changes nothing here. */
export async function apart(bench: Bench) {
  const who = "viewer" as const;
  const user = id("usr", 2);
  const personal = [ofService, privacy] as const;
  const theirs = { [seller]: "agreed", [payments]: "agreed" };
  const elsewhere = async (from: number) => {
    for (const [n, policy] of personal.entries()) {
      const { version } = published[policy];
      await recorded(bench, id("cns", from + n), { user, account: accounts.stranger, policy, version });
    }
    await bench.sync();
  };
  const single = (name: string, caller: CallerName, accepted: boolean) =>
    told(bench, name, 200, bench.at(terms, caller)).then((native) => {
      const found = native.json<Readonly<{ accepted: boolean }>>().accepted;
      bench.compare.note(name, found === accepted ? null : `is ${found}`);
    });
  await elsewhere(820);
  const there = { [ofService]: "elsewhere", [privacy]: "elsewhere", ...theirs };
  const page = await shown(bench, "who agreed in another account alone", who, there);
  await single("the terms, agreed to in another account alone", who, false);
  for (const one of personal)
    await told(bench, `the ${one}, here as well`, 201, agree(bench, page(one), who), { events: 1 });
  await bench.sync();
  const both = { [ofService]: "agreed", [privacy]: "agreed", ...theirs };
  await shown(bench, "who agreed in both accounts", who, both);
  await elsewhere(822);
  await shown(bench, "who agreed in the other account since", who, both, "back");
  await single("the terms, agreed to in the other account since", who, true);

  const back = (one: string) => bench.at(`/consents/${one}/withdraw`, who, { method: "POST" });
  await told(bench, "taking back what was agreed to in the other account", 403, back(id("cns", 822)));
  await told(bench, "taking back what was agreed to here", 200, back(page(ofService).revision), { events: 1 });
  await bench.sync();
  await shown(bench, "who took it back here", who, { ...both, [ofService]: "open" });
  await single("the terms, taken back here", who, false);
  await single("the terms, for a colleague who did not take them back", "manager", true);
  await shown(bench, "a colleague who did not take them back", "manager", both);
}

/** The route of the terms alone, which asks for what was shown as well. */
export async function termsAlone(bench: Bench) {
  const { version, contentFingerprint } = published[ofService];
  const who = "stranger" as const;
  const accept = (body: unknown, caller: CallerName = who) =>
    bench.at(`${terms}/accept`, caller, { method: "POST", body });
  const page = await told(bench, "the terms in force", 200, bench.at(terms, who));
  const said = page.json<Readonly<{ requiredVersion: string; contentFingerprint: string }>>();
  const isSaid = said.requiredVersion === version && said.contentFingerprint === contentFingerprint;
  bench.compare.note("the terms in force", isSaid ? null : JSON.stringify(said));
  for (const [name, body] of [
    ["no JSON", "{"],
    ["nothing", undefined],
    ["null", "null"],
    ["no fingerprint", { version }],
    ["another version", { version: "v1", contentFingerprint }],
    ["another fingerprint", { version, contentFingerprint: published[privacy].contentFingerprint }],
  ] as const)
    await told(bench, `the terms alone with ${name}`, 409, accept(body), changed);
  await told(bench, "the terms alone, by an agent", 403, accept({ version, contentFingerprint }, "agent"), forbidden);
  await told(bench, "the terms alone, by a guest", 403, accept({ version, contentFingerprint }, "checkout guest"));
  await told(bench, "the terms alone", 201, accept({ version, contentFingerprint }), { events: 1 });
  await bench.sync();
  await told(bench, "the terms alone, again", 200, accept("{"), { door: "back" });
  // What names the consent that follows is made of the id of this one, which is another on each side.
  const { native } = await bench.compare.same("all texts after the terms alone", 200, bench.at(path, who), {
    told: ({ text }) => readable(text).replace(/(?<="revision":")cns_0[0-9A-F]{25}/gu, "one"),
  });
  const [first] = native.json<Page>().agreements;
  bench.compare.note("all texts after the terms alone", first?.accepted === true ? null : JSON.stringify(first));
}

export async function died(bench: Bench) {
  const who = "member with a linked login" as const;
  const page = await shown(bench, "before a host dies", who, { ...open, [seller]: "agreed", [payments]: "agreed" });
  const [early, late] = deaths("identity.consent.recorded");
  for (const [death, one, after] of [
    [early, ofService, 201],
    [late, privacy, 200],
  ] as const) {
    const ask = agree(bench, page(one), who);
    await dies(bench, death, ask, 500, 201);
    await told(bench, `after a host died at ${death[0]}`, after, ask, { events: after === 201 ? 1 : 0 });
  }
  await bench.sync();
}

/** One of many is the first. The others said the same. */
export async function many(bench: Bench) {
  const who = "member without an email" as const;
  const answer = await bench.compare.alone("before many agree", "native", bench.at(path, who), "front", 200);
  for (const one of [ofService, privacy] as const) {
    const text = answer.json<Page>().agreements.find(({ policyKey }) => policyKey === one)!;
    const asks = Array.from({ length: crowded }, () => agree(bench, text, who));
    await crowd(bench, `many agree to the ${one}`, [201, 200, 409], asks, (done) => (done === 1 ? 1 : -1));
  }
}
