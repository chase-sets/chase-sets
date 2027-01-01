import type { Subject } from "./bench";
import { sameKept } from "./agent-call-logs";
import { expected, nobody, same, told, unavailable, wrong } from "./agent-calls";
import {
  changes as changesOf,
  content,
  doors,
  found,
  granted,
  inProgress,
  internal,
  operator,
  unknown as unclear,
  type Row,
} from "./agent-changing";
import { forget, sameKeys } from "./agent-kept-keys";
import { during, minted, throughMemberships } from "./agent-operators";
import { atOnce, type Bench } from "./bench";
import { accounts, id } from "./callers";
import { propose } from "./catalog-acceptance";
import { confirms, prepare } from "./catalog-batch-confirms";
import { chosen, record } from "./catalog-batch-previews";
import { batches, units } from "./catalog-batches";
import { named, reply, tables as made, unknown, withTcgdex } from "./catalog-creation";
import { everywhere } from "./catalog-measures";
import { catalogProviders } from "./catalog-providers-subject";
import { neutralHost, staging, well, withScrydex } from "./catalog-readiness";
import { lists, tables as refreshed, withProviders } from "./catalog-refresh";
import type { Answer, Door } from "./compare";
import { sides } from "./databases";

/** What agents of who operates the platform start at `/mcp` that asks a provider. */
export const agentCatalogProviders: Subject = {
  ...catalogProviders,
  mount: "agent-tools",
  native: "agent-tools,catalog-providers",
  // What is kept of calls is in the platform's own database, which comes with the count of streams.
  hasStreams: true,
  keepsCalls: true,
  // Identity's events say who operates the platform.
  grants: { ...catalogProviders.grants, identity: ["SELECT ON event_store_events"] },
};

/** What an operator agrees to. A batch is confirmed with its own plan, and what only asks has nothing. */
const sentences = {
  "catalog.preview-scope-sync-batch": "",
  "catalog.confirm-scope-sync-batch": "",
  "catalog.run-provider-refresh": "Run Provider Refresh.",
  "catalog.create-scopes-from-proposals": "Create Scopes From Proposals.",
} as const;
type Tool = keyof typeof sentences;
const preview = "catalog.preview-scope-sync-batch";
const confirm = "catalog.confirm-scope-sync-batch";
const refresh = "catalog.run-provider-refresh";
const create = "catalog.create-scopes-from-proposals";

/** Each with arguments that fit, about what is not there. No provider is asked for any of them. */
const ofNothing: Readonly<Record<Tool, Row>> = {
  [preview]: chosen(),
  [confirm]: { ...chosen(), planFingerprint: "p" },
  [refresh]: { providerKey: " " },
  [create]: { proposals: [{ proposalId: "nobody" }] },
};
const tools = Object.keys(ofNothing) as readonly Tool[];

const read = (answer: Answer) => told({ ...answer, text: neutralHost(answer.text) });
const { asks: asked, alike } = changesOf("catalog", sentences, read);
/** What only asks takes neither a key nor a confirmation. */
const without = { idempotencyKey: undefined, confirmed: undefined, confirmationText: undefined };
const asks = (tool: Tool, given: Row, headers: Readonly<Record<string, string>>) => {
  const own = tool === confirm ? { confirmationText: given.planFingerprint, ...given } : given;
  return asked(tool, tool === preview ? { ...given, ...without } : own, headers);
};

const rows = (table: string, order: string) => `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${order}`;
const stored = {
  batches: rows(batches, "created_at, batch_id"),
  "sets of batches": rows(units, "batch_id, ordinal"),
} as const;
const kept = async ({ compare, databases }: Bench, name: string, of: Readonly<Record<string, string>>) => {
  let count = 0;
  for (const [table, sql] of Object.entries(of))
    count += await compare.rows(`${table} ${name}`, (side) => databases.on(side, "catalog"), sql);
  return count;
};
const batchesOf = async ({ databases }: Bench) => {
  const { rows: found } = await databases
    .on("native", "catalog")
    .query<{ n: number }>(`SELECT count(*)::int AS n FROM ${batches}`);
  return found[0]!.n;
};

type Come = Readonly<{
  /** The words it is refused in, or "refused" for whatever words both have. */
  says?: string;
  /** Only the TypeScript API tells it. */
  isLeft?: boolean;
  /** Who is asked first. */
  door?: Door;
}>;
/**
 * Asks for something, and again under the same key at the other host. The second answer is the first. What a
 * tool leaves it leaves before its key is used, so the repetition is left too.
 */
async function carry(bench: Bench, name: string, tool: Tool, given: Row, come: Come = {}) {
  const { says, isLeft = false, door = "front" } = come;
  const ask = asks(tool, given, operator(bench));
  const told = (its: string, at: Door) =>
    same(bench.compare, its, 200, ask, { told: read, door: at, relayed: isLeft || at === "back" });
  const answers = await told(name, door);
  if (says === "refused") bench.compare.note(name, wrong(answers) === null ? "is not refused" : null);
  else expected(bench, name, answers, says ?? null);
  if (wrong(answers)?.startsWith(internal)) bench.compare.note(name, "failed");
  if (tool === preview) return answers;
  const again = await told(`${name}, again`, door === "front" ? "back" : "front");
  found(bench, `${name}, again: its words`, wrong(again), wrong(answers));
  return answers;
}

/** Lets the `operator` operate the platform, which every phase but the first needs. */
async function seated(bench: Bench) {
  const { rows: seats } = await bench.databases
    .on("native", "identity")
    .query("SELECT FROM event_store_events WHERE stream_id = $1", [`identity.membership-${id("mbr", 1)}`]);
  if (seats.length === 0) await granted(bench, 1, "platform-admin", accounts.owner);
}

/** Whoever does not operate the platform is told nothing of what these do. */
export const everybody = withScrydex(async (bench, scrydex) => {
  const it = confirms(bench, scrydex);
  scrydex.answer(well);
  await it.start();
  for (const [name, { headers, may }] of Object.entries(bench.fixture.callers))
    for (const tool of tools) {
      const its = `${tool} for ${name}`;
      const answers = await alike(bench, its, may === null ? 401 : 200, asks(tool, ofNothing[tool], headers));
      expected(bench, its, answers, may === null ? nobody : unavailable);
    }
  it.asks("who may not", { typescript: 0, native: 0 });
  await sameKept(bench, "what was kept of every caller", 30);
});

/** What is refused before a provider is asked. */
export const misfits = withScrydex(async (bench, scrydex) => {
  await seated(bench);
  const it = confirms(bench, scrydex);
  scrydex.answer(well);
  await it.start();
  const plan = { planFingerprint: "p" };
  const ids = (scopeRecordIds: unknown) => ({ selection: { mode: "ids", scopeRecordIds } });
  const selections: readonly Row[] = [
    { selection: {} },
    { selection: { mode: "all" } },
    ids("csr"),
    ids([" "]),
    { selection: { mode: "matching-scope", query: { scopeKind: "card" } } },
    { ...chosen(), budget: { maxScopesPerTurn: 26 } },
    { ...chosen(), budget: { maxScopesPerTurn: 1.5 } },
    { ...chosen(), budget: { providerRequestLimits: { tcgdex: -1 } } },
  ];
  const wrongOnes: readonly (readonly [Tool, Row])[] = [
    ...tools.flatMap((tool) => [
      [tool, {}] as const,
      [tool, { ...ofNothing[tool], more: 1 }] as const,
      ...(tool === preview ? [] : [[tool, { ...ofNothing[tool], confirmed: false }] as const]),
      ...(tool === preview ? [] : [[tool, { ...ofNothing[tool], confirmationText: "Yes." }] as const]),
    ]),
    ...selections.flatMap((one) => [[preview, one] as const, [confirm, { ...one, ...plan }] as const]),
    [preview, { ...chosen(), importAgain: "true" }],
    [confirm, { ...chosen(), planFingerprint: " " }],
    [confirm, { ...chosen(), ...plan, importAgain: true }],
    [confirm, { ...chosen(), ...plan, importAgain: true, previewedAt: " " }],
    [refresh, { providerKey: 7 }],
    [refresh, { providerKey: "" }],
    [refresh, { providerKey: " \u00a0" }],
    ...[[], ["a"], [{}], [{ proposalId: " " }], [{ proposalId: "a" }, { proposalId: " a" }]].map(
      (proposals) => [create, { proposals }] as const,
    ),
    [create, { proposals: [{ proposalId: "a", releaseDate: "2023-02-29" }] }],
    [create, { proposals: Array.from({ length: 51 }, (_, n) => ({ proposalId: `nobody ${n}` })) }],
  ];
  for (const [tool, given] of wrongOnes)
    await carry(bench, `${tool} given ${JSON.stringify(given).slice(0, 200)}`, tool, given, { says: "refused" });
  it.asks("what does not fit", { typescript: 0, native: 0 });
  await sameKept(bench, "what was kept of misfits", 60);
  await sameKeys(bench, "the keys of misfits", 5);
});

/** Batches that an operator's agent looks at and confirms. */
export const batched = withScrydex(async (bench, scrydex) => {
  await seated(bench);
  const it = confirms(bench, scrydex);
  const { add, both, looked, gone } = it;
  scrydex.answer(well);
  await prepare(it);
  await gone();
  const two = chosen("magic_set", "Upper");
  for (const [name, given] of Object.entries({
    "two sets, looked at": two,
    "the same again, looked at": { ...two, importAgain: true },
    "sets with limits, looked at": { ...two, budget: { maxScopesPerTurn: 3 } },
    "a set that is paid for, looked at": chosen("paid"),
    "a set that is mapped to nobody, looked at": chosen("alone"),
    "nothing, looked at": chosen(),
  }))
    await carry(bench, name, preview, given);
  await add(
    "catalog_scope_records",
    Array.from({ length: 251 }, (_, n) => record(`many_${n}`, "yugioh", "series", { lifecycle_status: "draft" })),
  );
  const many = chosen(...Array.from({ length: 251 }, (_, n) => `many_${n}`));
  await carry(bench, "more than are planned here, looked at", preview, many, { isLeft: true });
  const tooMany = { ...many, planFingerprint: "p" };
  await carry(bench, "more than are planned here", confirm, tooMany, { isLeft: true, says: "refused" });
  await both("DELETE FROM catalog_scope_records WHERE scope_record_id LIKE 'csr\\_batch\\_many\\_%'");

  /** Confirms, and says how many batches there are then. */
  const confirmed = async (name: string, given: Row, count: number, come?: Come) => {
    const answers = await carry(bench, name, confirm, given, come);
    found(bench, `${name}: the batches`, await batchesOf(bench), count);
    await kept(bench, name, stored);
    return answers;
  };
  const plan = await looked("two sets", two);
  await confirmed("two sets", plan, 1);
  await confirmed("two sets under another key", plan, 1);
  await gone();
  await confirmed("two sets that the other host is asked for first", plan, 1, { door: "back" });
  await gone();
  const isOne = (code: string, answers: Awaited<ReturnType<typeof confirmed>>) =>
    bench.compare.note(code, wrong(answers)?.startsWith(`{"code":"${code}"`) ? null : `is ${wrong(answers)}`);
  const old = { ...plan, planFingerprint: "0".repeat(64) };
  isOne("scope_sync_batch_stale_preview", await confirmed("another plan", old, 0, { says: "refused" }));
  const held = await looked("sets of which one is mapped to nobody", chosen("magic_set", "alone"));
  const name = "sets of which one is mapped to nobody";
  isOne("scope_sync_batch_blocked", await confirmed(name, held, 0, { says: "refused" }));
  const again = await looked("two sets again", { ...two, importAgain: true });
  const at = { ...again, previewedAt: "2027-03-02T03:04:05.678Z" };
  await confirmed("two sets again", at, 1);
  await confirmed("two sets again under another key", at, 1);
  await gone();
  await confirmed("a time that only the TypeScript reads", { ...again, previewedAt: "Jan 2 2027" }, 1, {
    isLeft: true,
  });
  await gone();
  await sameKept(bench, "what was kept of batches", 25);
  await sameKeys(bench, "the keys of batches", 9);
});

/** Providers that an operator's agent has read now. */
export const providersRead = withProviders(async (bench, { asked: askedOf, says }, _free, world) => {
  await seated(bench);
  const run = async (name: string, providerKey: string, come?: Come, isAsked = true) => {
    const answers = await carry(bench, name, refresh, { providerKey }, come);
    askedOf(name, isAsked, come?.isLeft || come?.door === "back");
    await kept(bench, name, refreshed);
    return content(answers.native);
  };
  for (const provider of ["tcgdex", " LORCAST ", "scryfall"])
    found(bench, `${provider} is read`, (await run(`${provider} is read`, provider))?.status, "succeeded");
  await run("one that the other host reads", "ygoprodeck", { door: "back" });
  await run("one that is too large here", "mtgjson", { isLeft: true });
  await carry(bench, "one that nobody knows", refresh, { providerKey: "nobody" }, { isLeft: true });
  askedOf("one that nobody knows", false);
  says({ [lists.ygoprodeck]: { status: 503, body: "secret of a provider" } });
  const failed = await run("one that does not answer", "ygoprodeck");
  found(bench, "one that does not answer", failed?.status, "failed");
  says(world);
  await bench.sync();
  await sameKept(bench, "what was kept of providers", 14);
  await sameKeys(bench, "the keys of providers", 7);
});

/** Sets that an operator's agent makes of proposals. */
export const sets = withTcgdex(async (bench, { both, sets: askedOf }, tcgdex) => {
  await seated(bench);
  tcgdex.answer((path) => {
    const own = path.slice(path.lastIndexOf("/") + 1);
    return reply({ id: own, releaseDate: "2022-02-02", tcgOnline: `AG-${own}` });
  });
  const run = async (name: string, proposals: readonly Row[], come?: Come) => {
    const answers = await carry(bench, name, create, { proposals }, come);
    askedOf(name);
    await kept(bench, name, made);
    return content(answers.native)?.counts as Row | undefined;
  };
  const plain = await propose(bench, "agent plain", { product_domain: "magic" });
  const known = await propose(bench, "agent asked", unknown("agents"));
  const both_ = [named(plain), named(known), named("nobody")];
  found(bench, "sets that are made", (await run("sets that are made", both_))?.created, 2);
  await run("sets that are made under another key", both_);
  const other = [named(await propose(bench, "agent other", { product_domain: "magic" }))];
  await run("one that the other host makes", other, { door: "back" });
  const lease = ["catalog-scope-creation"];
  await both(
    "INSERT INTO catalog_sync_fanout_leases VALUES ($1, 'someone else', clock_timestamp() + interval '1 hour')",
    lease,
  );
  const waiting = [named(await propose(bench, "agent waiting", { product_domain: "magic" }))];
  await run("one while someone else makes one", waiting, { says: "refused" });
  await both("DELETE FROM catalog_sync_fanout_leases WHERE lease_key = $1", lease);
  await run("one once nobody else makes one", waiting);
  await bench.sync();
  await sameKept(bench, "what was kept of sets", 10);
  await sameKeys(bench, "the keys of sets", 5);
});

/** Without what Scrydex is asked with, the TypeScript API answers it all. */
export const unset = withScrydex(async (bench, scrydex) => {
  await seated(bench);
  const it = confirms(bench, scrydex);
  scrydex.answer(well);
  await it.start({ SCRYDEX_API_KEY: "" });
  for (const tool of tools) {
    const says = tool === confirm || tool === refresh ? "refused" : undefined;
    await carry(bench, `${tool} without a key of Scrydex`, tool, ofNothing[tool], {
      isLeft: true,
      ...(says && { says }),
    });
  }
  await sameKept(bench, "what was kept without a key of Scrydex", 7);
  await sameKeys(bench, "the keys without a key of Scrydex", 3);
});

/** Where the Catalog fails, nobody knows what came of the change, and its key stays used. */
export const failures = withScrydex(async (bench, scrydex) => {
  await seated(bench);
  const it = confirms(bench, scrydex);
  scrydex.answer(well);
  await prepare(it);
  await it.gone();
  const plan = await it.looked("sets that cannot be stored", chosen("magic_set", "Upper"));
  for (const [table, tool, given] of [
    [units, confirm, plan],
    ["catalog_provider_refresh_schedule", refresh, { providerKey: "scryfall" }],
    ["catalog_scope_record_proposals", create, ofNothing[create]],
  ] as const) {
    const ask = asks(tool, given, operator(bench));
    const its = `${tool} without ${table}`;
    await everywhere(bench, [`ALTER TABLE ${table} RENAME TO ${table}_away`]);
    expected(bench, its, await alike(bench, its, 200, ask), `${internal} ${unclear}`);
    await everywhere(bench, [`ALTER TABLE ${table}_away RENAME TO ${table}`]);
    for (const door of doors)
      expected(bench, `${its}, ${door}`, await alike(bench, `${its}, ${door}`, 200, ask, door), inProgress);
  }
  found(bench, "the batches of failures", await batchesOf(bench), 0);
  await sameKept(bench, "what was kept of failures", 3);
  await sameKeys(bench, "the keys of failures", 3);
});

/** One key starts one batch, however many ask at once. */
export const crowds = withScrydex(async (bench, scrydex) => {
  await seated(bench);
  const it = confirms(bench, scrydex);
  scrydex.answer(well);
  await prepare(it);
  await it.gone();
  const plan = await it.looked("two sets, by many", chosen("magic_set", "Upper"));
  const ask = asks(confirm, plan, operator(bench))("native");
  const once = await atOnce(
    bench,
    "one key many times",
    [200],
    Array.from({ length: 6 }, () => ask),
  );
  const odd = once.map((native) => wrong({ native, typescript: native }));
  found(bench, "what else is told of one key", odd.filter((one) => one !== null && one !== inProgress).length, 0);
  found(bench, "the batches of one key", await batchesOf(bench), 1);
  await it.gone();
  await forget(bench);
});

/** Whoever operates the platform, for as long as Identity says so. */
export const operating = withScrydex(async (bench, scrydex) => {
  await seated(bench);
  const it = confirms(bench, scrydex);
  scrydex.answer(well);
  await it.start();
  await throughMemberships(bench, async (when, callers, isOperator) => {
    for (const [name, headers] of Object.entries(callers))
      for (const tool of when === during ? tools : ([preview, refresh] as const)) {
        const its = `${tool} for the ${name} ${when}`;
        const mayRead = isOperator && name !== "agent without operations";
        const may = mayRead && (name !== "agent that reads" || tool === preview);
        const answers = await alike(bench, its, 200, asks(tool, ofNothing[tool], headers));
        bench.compare.note(its, (wrong(answers) === unavailable) === !may ? null : `says ${wrong(answers)}`);
      }
  });
  await forget(bench);
});

/** Everything that is left is the same on both sides, and no log says what proves something. */
export async function logs(bench: Bench) {
  const { compare, fixture, hosts } = bench;
  await bench.sync();
  await kept(bench, "at last", { ...stored, ...refreshed, ...made });
  for (const [name, said] of [
    ["the logs", hosts.logs()],
    ["what was exported", hosts.exported()],
  ] as const)
    for (const one of [...fixture.secrets, ...minted, staging.SCRYDEX_TEAM_ID!.trim(), "secret of a provider"])
      compare.note(name, said.includes(one) ? "holds what it must not" : null);
  for (const side of sides) {
    const { rows: events } = await bench.databases.on(side, "catalog").query(made.events);
    compare.note(`the events, ${side}`, events.length > 0 ? null : "are none");
  }
}
