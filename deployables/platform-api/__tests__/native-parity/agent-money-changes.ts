import { sameKept } from "./agent-call-logs";
import { busy, call, expected, nobody, same, unavailable, wrong } from "./agent-calls";
import { inProgress, otherArguments, sameKeys, unknown } from "./agent-kept-keys";
import { during, throughMemberships } from "./agent-operators";
import { atOnce, type Bench } from "./bench";
import { accounts, id } from "./callers";
import { expected as found } from "./checkout-cart-changes";
import type { Answer } from "./compare";
import { sides, type Side } from "./databases";
import { joins, parts } from "./settlement-members";
import { keep, later } from "./settlement-prepaid";
import { hold, seller } from "./settlement-support-holds";
import { ago, minute } from "./times";
import { writesIn } from "./writes";

type Row = Readonly<Record<string, unknown>>;
type Said = Row & Readonly<{ outcome?: string; reason?: string }>;

const setAside = "settlement.set-aside-kept-funding-fact";
const giveBack = "settlement.return-kept-funding-facts";
const release = "settlement.release-support-hold";
/** What an operator agrees to, in the words of each. */
const sentences = {
  [setAside]: "Set Aside Kept Funding Fact.",
  [giveBack]: "Return Kept Funding Facts.",
  [release]: "Release Support Hold.",
} as const;
type Tool = keyof typeof sentences;
const tools = Object.keys(sentences) as readonly Tool[];
const { align, stored } = writesIn("settlement");
const facts = "settlement_wallet_funding_kept_facts";
const actions = "settlement_wallet_funding_kept_fact_actions";
const doors = ["front", "back"] as const;
const because = "The account asked for it.";
const internal = "Internal server error.";

let keys = 0;
const key = () => `money key ${(keys += 1)}`;
const given = (tool: Tool, change: Row): Row => ({
  reason: because,
  idempotencyKey: key(),
  confirmed: true,
  confirmationText: sentences[tool],
  ...change,
});
const nothing = (tool: Tool): Row =>
  tool === release
    ? { accountId: seller, supportRequestId: id("sup", 9_999), holdVersion: 3 }
    : { eventId: "evt_nobody" };
/** The owner operates the platform from the first phase on, by what the stream of their membership says. */
const operator = ({ fixture }: Bench) => fixture.callers.owner.headers;
const asks = (bench: Bench, tool: Tool, change: Row = {}) => call(tool, given(tool, change), operator(bench));
const said = (answer: Answer) =>
  answer.json<Readonly<{ result?: Readonly<{ structuredContent?: Said }> }>>().result?.structuredContent;

/** Asked for at both hosts under one key, it is done once, and both say what became of it. */
async function does(bench: Bench, name: string, tool: Tool, change: Row, outcome: string, reason?: string) {
  const ask = asks(bench, tool, change);
  for (const door of keys % 2 ? doors : ([...doors].reverse() as readonly (typeof doors)[number][])) {
    const its = `${name}, by ${door}`;
    const answers = await same(bench.compare, its, 200, ask, { door });
    expected(bench, its, answers, null);
    const told = said(answers.native);
    found(bench, its, `${told?.outcome} ${told?.reason}`, `${outcome} ${reason}`);
  }
}

export async function everybody(bench: Bench) {
  const { compare, fixture } = bench;
  for (const [name, { headers, may }] of Object.entries(fixture.callers))
    for (const tool of tools) {
      const its = `${tool} for ${name}`;
      const ask = call(tool, given(tool, nothing(tool)), headers);
      expected(
        bench,
        its,
        await same(compare, its, may === null ? 401 : 200, ask),
        may === null ? nobody : unavailable,
      );
    }
  await throughMemberships(bench, async (when, callers, operates) => {
    for (const [name, headers] of Object.entries(callers))
      for (const tool of when === during ? tools : ([release] as const)) {
        const its = `${tool} for the ${name} ${when}`;
        const may = operates && name !== "agent without operations" && name !== "agent that reads";
        const answers = await same(compare, its, 200, call(tool, given(tool, nothing(tool)), headers));
        expected(bench, its, answers, may ? null : unavailable);
        if (may) found(bench, its, said(answers.native)?.reason, "not-found");
      }
  });
  await sameKept(bench, "what was kept of every caller", 50);
  await sameKeys(bench, "the keys of every caller", 10);
}

const refusalOf = (answer: Answer) => wrong({ native: answer, typescript: answer });

/** One caller makes two changes at once. Whoever is refused for that asks again, under the same key. */
async function together(bench: Bench, name: string, tool: Tool, change: Row) {
  const many = Array.from({ length: 4 }, () => asks(bench, tool, change));
  const answers: Answer[] = [];
  const first = await atOnce(bench, name, [200], many);
  found(bench, `${name}, two at once`, first.filter((answer) => refusalOf(answer) !== busy).length >= 2, true);
  for (const [n, answer] of first.entries()) {
    const again = () => bench.compare.alone(`${name}, again`, "native", many[n]!, "front", 200);
    answers.push(refusalOf(answer) === busy ? await again() : answer);
  }
  return answers;
}

/** What does not fit is refused in words, and changes nothing. */
export async function misfits(bench: Bench) {
  const { compare } = bench;
  await align(bench);
  const before = await stored(bench);
  const tooLong = "reason is required and must be at most 500 characters.";
  const long = "\u{1f409}".repeat(250);
  for (const [tool, change, words] of [
    ...([setAside, giveBack] as const).flatMap(
      (tool) =>
        [
          [tool, { eventId: "" }, "eventId is required."],
          [tool, { eventId: " \ufeff", reason: "" }, "eventId is required."],
          [tool, { eventId: "evt_nobody", reason: "" }, "reason is required."],
          [tool, { eventId: "evt_nobody", reason: " \u00a0\n" }, "reason is required."],
          [tool, { eventId: "evt_nobody", reason: `${long}x` }, tooLong],
        ] as const,
    ),
    [release, { holdVersion: 2 ** 53, accountId: "" }, "holdVersion must be an integer."],
    [release, { accountId: " ", supportRequestId: "" }, "accountId is required."],
    [release, { supportRequestId: "", reason: "" }, "supportRequestId is required."],
    [release, { reason: " " }, "reason is required."],
    [release, { reason: `${long}x` }, "A release reason must be at most 500 characters."],
  ] as const) {
    const args = { ...nothing(tool), ...change };
    const its = `${tool} given ${JSON.stringify(change).slice(0, 60)}`;
    const ask = asks(bench, tool, args);
    for (const door of doors)
      expected(bench, `${its}, by ${door}`, await same(compare, `${its}, by ${door}`, 200, ask, { door }), words);
  }
  for (const [tool, change] of [
    [setAside, { eventId: 5 }],
    [setAside, { eventId: undefined }],
    [giveBack, { eventId: "evt_nobody", accountId: seller }],
    [release, { holdVersion: "3" }],
    [release, { holdVersion: 3.5 }],
    [release, { holdVersion: undefined }],
    [release, { reason: undefined }],
  ] as const) {
    const its = `${tool} given ${JSON.stringify({ was: Object.keys(change), ...change })}`;
    const answers = await same(compare, its, 200, asks(bench, tool, { ...nothing(tool), ...change }));
    found(bench, its, wrong(answers)?.startsWith("Invalid MCP tool arguments."), true);
  }
  found(bench, "what misfits stored", await stored(bench), before);
  await sameKept(bench, "what was kept of misfits", 30);
  await sameKeys(bench, "the keys of misfits", 15);
}

/** Facts about added funds that wait to be applied. */
export async function keptFacts(bench: Bench) {
  const { compare } = bench;
  const [stuck, twice, held, busy, other] = ["stuck", "twice", "held", "busy", "other"].map((name) => `evt_${name}`);
  await keep(bench, stuck!, { funding_id: "wfp_agent" });
  await keep(bench, other!, { funding_id: "wfp_agent", applying_until: ago(minute) });
  await keep(bench, twice!, { attempt_count: 2 });
  await keep(bench, held!, { held_reason: "refund-without-reservation" });
  await keep(bench, busy!, { applying_until: later });

  await does(
    bench,
    "one that keeps failing",
    setAside,
    { eventId: ` ${stuck}\n`, reason: ` ${because} ` },
    "set-aside",
  );
  await does(bench, "the same under another key", setAside, { eventId: stuck }, "refused", "already-held");
  await does(bench, "one of the same funding", setAside, { eventId: other }, "set-aside");
  await does(bench, "one that failed twice", setAside, { eventId: twice }, "refused", "not-failing");
  await does(bench, "one held for another reason", setAside, { eventId: held }, "refused", "already-held");
  await does(bench, "one that is being applied", setAside, { eventId: busy }, "refused", "being-applied");
  await does(bench, "one that is nowhere", setAside, { eventId: "evt_nobody" }, "refused", "not-found");
  await does(bench, "one that is not aside", giveBack, { eventId: twice }, "refused", "not-set-aside");
  await does(bench, "none to give back", giveBack, { eventId: "evt_nobody" }, "refused", "not-found");
  await does(bench, "both of a funding", giveBack, { eventId: other }, "returned");
  await does(bench, "both under another key", giveBack, { eventId: stuck }, "refused", "not-set-aside");

  const args = given(setAside, { eventId: twice });
  await same(compare, "a fact under a key", 200, call(setAside, args, operator(bench)));
  const more = call(setAside, { ...args, eventId: held }, operator(bench));
  expected(bench, "another fact under it", await same(compare, "another fact under it", 200, more), otherArguments);
  await sameKept(bench, "what was kept of facts", 20);
  await sameKeys(bench, "the keys of facts", 12);
}

/** Holds on a seller's sales, each of which is released once. */
export async function holds(bench: Bench) {
  await align(bench);
  // Identity's page of the owner, without which nobody can say which accounts are theirs.
  await joins(bench, 1, accounts.owner);
  const [ended, runs, over, own, stale] = [2_200, 2_201, 2_202, 2_203, 2_204] as const;
  await hold(bench, ended);
  await hold(bench, runs, { status: "opened", resolution_type: null });
  await hold(bench, over, { active: false });
  await hold(bench, own, { buyer_account_id: accounts.owner });
  await hold(bench, stale);
  const of = (n: number, change: Row = {}) => ({
    accountId: seller,
    supportRequestId: id("sup", n),
    holdVersion: 3,
    ...change,
  });
  const long = ` ${"\u{1f409}".repeat(250)} `;
  const before = await stored(bench);
  await does(bench, "a hold that nothing else ends", release, of(ended, { reason: long }), "released");
  found(bench, "the events of one release", await stored(bench), before + 1);
  await does(bench, "the same under another key", release, of(ended), "already-released");
  await does(bench, "a request that runs", release, of(runs), "refused", "in-progress");
  await does(bench, "one that is over", release, of(over), "refused", "not-held");
  await does(bench, "their own sale", release, of(own), "refused", "own-sale");
  await does(bench, "an earlier version", release, of(stale, { holdVersion: 2 }), "refused", "stale");
  await does(
    bench,
    "one of another account",
    release,
    of(stale, { accountId: accounts.owner }),
    "refused",
    "not-found",
  );
  // They are part of it as well when they are signed in to another account of theirs.
  await joins(bench, 1, seller);
  await does(bench, "what another account of theirs sold", release, of(stale), "refused", "own-sale");
  await parts(bench, 1, seller);
  await does(bench, "what they have no part in any more", release, of(stale), "released");
  found(bench, "the events of two releases", await stored(bench), before + 2);
  await align(bench);
  await sameKept(bench, "what was kept of holds", 15);
  await sameKeys(bench, "the keys of holds", 9);
}

/** What fails here may have been done, so its key stays used. */
export async function failures(bench: Bench) {
  const { compare, databases } = bench;
  const move = async (from: string, to: string) => {
    for (const side of sides) await databases.on(side, "settlement").query(`ALTER TABLE ${from} RENAME TO ${to}`);
  };
  for (const tool of tools) {
    const table = tool === release ? "settlement_support_holds" : facts;
    const ask = asks(bench, tool, nothing(tool));
    await move(table, `${table}_away`);
    const its = `${tool} that fails`;
    expected(bench, its, await same(compare, its, 200, ask), `${internal} ${unknown}`);
    await move(`${table}_away`, table);
    for (const door of doors)
      expected(bench, `${its}, by ${door}`, await same(compare, `${its}, by ${door}`, 200, ask, { door }), inProgress);
  }
  await sameKept(bench, "what was kept of failures", 3);
  await sameKeys(bench, "the keys of failures", 3);
}

/** Both sides hold the same facts, and the same of what operators did with them. */
export async function kept({ compare, databases }: Bench) {
  const on = (side: Side) => databases.on(side, "settlement");
  const rows = await compare.rows(
    facts,
    on,
    `SELECT (to_jsonb(fact) - 'operator_action_at' || jsonb_build_object('was_acted_on', operator_action_at IS NOT NULL))::text AS row
      FROM ${facts} fact ORDER BY event_id`,
  );
  compare.note(facts, rows >= 5 ? null : `only ${rows} rows`);
  const acts = await compare.rows(
    actions,
    on,
    `SELECT (to_jsonb(act) - 'acted_at' - 'action_id')::text AS row FROM ${actions} act ORDER BY acted_at`,
  );
  found({ compare } as Bench, actions, acts, 3);
}

/** Asked for many times at once, at either host, each is done once. The two sides differ from here on. */
export async function crowds(bench: Bench) {
  const { compare } = bench;
  const outcomes = (answers: readonly Answer[], outcome: string) =>
    answers.filter((answer) => said(answer)?.outcome === outcome).length;
  const refusals = (answers: readonly Answer[]) => answers.map(refusalOf).filter((words) => words !== null);
  await hold(bench, 2_210);
  await hold(bench, 2_211);
  const of = (n: number) => ({ accountId: seller, supportRequestId: id("sup", n), holdVersion: 3 });
  let before = await stored(bench);
  const one = asks(bench, release, of(2_210));
  const once = await atOnce(
    bench,
    "one key many times",
    [200],
    Array.from({ length: 6 }, () => one),
  );
  found(bench, "what one key stored", await stored(bench), before + 1);
  const odd = refusals(once).filter((words) => words !== inProgress);
  found(bench, "what else is told of one key", odd.join(), "");
  found(bench, "who is told of one release", outcomes(once, "released") >= 1, true);

  before = await stored(bench);
  const many = await together(bench, "one hold by many keys", release, of(2_211));
  found(bench, "what many keys stored", await stored(bench), before + 1);
  found(bench, "who released it", outcomes(many, "released"), 1);
  found(bench, "who came after", outcomes(many, "already-released"), 3);
  compare.note("one hold by many keys", refusals(many).join() || null);

  await keep(bench, "evt_crowd", { funding_id: "wfp_crowd" });
  const aside = await together(bench, "one fact by many keys", setAside, { eventId: "evt_crowd" });
  found(bench, "who set it aside", outcomes(aside, "set-aside"), 1);
  found(bench, "who was refused", outcomes(aside, "refused"), 3);
  compare.note("one fact by many keys", refusals(aside).join() || null);
}
