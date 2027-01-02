import { readFile } from "node:fs/promises";
import type { PlatformApiContextName } from "../../src/config";
import { atOnce, everyCaller, type Bench } from "./bench";
import { insert, type CallerName } from "./callers";
import type { Answer } from "./compare";
import { sides, type Side } from "./databases";
import { after, applied } from "./freshness";
import { expected, unread } from "./payments-reads";
import { noted } from "./platform-operations-fixtures";
import { kept, owners } from "./policy-console-subject";
import { ago, day } from "./times";

export type Row = Readonly<Record<string, unknown>>;
export type Policy = Readonly<{ policyKey: string; contextName: PlatformApiContextName; defaultValue: unknown }>;
type Listed = Readonly<{ items: readonly Row[] }>;
export type Overview = Readonly<{ current: Row; upcoming: readonly Row[] }>;

export const operator: CallerName = "platform admin";
const own = "platform-operations";
const contexts = [own, ...owners] as const;
export const all = "/policy-console";
const [documents, history] = ["platform_policy_documents", "platform_policy_document_history"] as const;
export const one = (key: string) => `${all}/${key}`;
export const documentOf = (key: string, documentId: string) => `${one(key)}/documents/${documentId}`;

const list =
  "../../../../bounded-contexts/platform-operations/support/runtime-support/platform-operations-api/src/policies.json";
export const known = async () =>
  JSON.parse(await readFile(new URL(list, import.meta.url), "utf8")) as readonly Policy[];

const run = async ({ databases }: Bench, context: PlatformApiContextName, sql: string) => {
  for (const side of sides) await databases.on(side, context).query(sql);
};

/** Nobody has set any policy. */
export async function forget(bench: Bench) {
  for (const context of contexts)
    for (const table of [history, documents]) await run(bench, context, `DELETE FROM ${table}`);
}

/** Things a stored value can be, which no policy has to be able to read. */
const oddValues: readonly unknown[] = [
  { b: 1, a: [1.5, 1e21, 0.000_000_1], "10": '\u00e9\u2028"</script>', "9": null },
  [],
  null,
  "a text",
  9_007_199_254_740_991,
  { nested: { z: [{ y: false }], a: "" } },
];

/** Puts a document on both sides. */
async function put({ databases }: Bench, context: PlatformApiContextName, { value = {}, ...change }: Row) {
  const row = {
    schema_summary: "{ what it was then }",
    status: "active",
    value: JSON.stringify(value),
    effective_until: null,
    created_at: ago(20 * day),
    updated_at: ago(5 * day),
    stream_version: 1,
    ...change,
  };
  for (const side of sides) await insert(databases.on(side, context), documents, row);
}

/** What is in force of a policy, what comes after it, and all that must not be taken for either. */
async function store(bench: Bench, { policyKey, contextName }: Policy, n: number) {
  const value = oddValues[n % oddValues.length];
  const add = (tag: string, from: number, until: number | null, change: Row = {}) =>
    put(bench, contextName, {
      document_id: `${tag}:${policyKey}`,
      policy_key: policyKey,
      context_name: contextName,
      value: { tag },
      effective_from: ago(from),
      effective_until: until === null ? null : ago(until),
      ...change,
    });
  await add("current", 2 * day, -day, { value });
  await add("a-tie", 2 * day, -day);
  await add("a-older", 2 * day, -day, { updated_at: ago(6 * day) });
  await add("next", -day, -2 * day);
  await add("before", 9 * day, 2 * day);
  await add("off", day, null, { status: "inactive" });
  // Of some a later one has ended, and of the others one is still to come.
  if (n % 2 === 0) await add("ended", day, day / 2);
  else await add("last", -2 * day, null, { value });
}

async function overviews(bench: Bench, when: string, holds: (told: Overview, policy: Policy, n: number) => boolean) {
  const { compare, at } = bench;
  for (const [n, policy] of (await known()).entries()) {
    const title = `${policy.policyKey} ${when}`;
    const { native } = await compare.same(title, 200, at(one(policy.policyKey), operator));
    if (native.status !== 200) continue;
    compare.note(title, holds(native.json<Overview>(), policy, n) ? null : "is told otherwise than it is");
  }
}

/** What holds while nobody has set a policy. */
export async function unset(bench: Bench) {
  const { compare, at } = bench;
  await forget(bench);
  const right = (await known()).map(({ policyKey }) => [policyKey, "fallback"]);
  const { native } = await compare.same("the policies nobody has set", 200, at(all, operator));
  const told = () => native.json<Listed>().items.map(({ policyKey, status }) => [policyKey, status]);
  expected(bench, "the policies nobody has set", native, told, right);
  await compare.same("the policies by any query", 200, at(`${all}?at=2020-01-01&limit=ten`, operator));
  await overviews(bench, "unset", ({ current, upcoming }) => current.source === "fallback" && upcoming.length === 0);
}

/** What was stored of every policy, whichever context has it, and each document. */
export async function stored(bench: Bench) {
  const { compare, at } = bench;
  await forget(bench);
  const policies = await known();
  for (const [n, policy] of policies.entries()) await store(bench, policy, n);
  // A policy of each context that is not in the console, and one that lies with another context than its own.
  const [first, last] = [policies[0]!, policies.at(-1)!];
  const later = { effective_from: ago(-3 * day) };
  for (const context of contexts)
    await put(bench, context, {
      ...later,
      document_id: "strange",
      policy_key: `${context}.parity`,
      context_name: context,
    });
  await put(bench, "payments", {
    ...later,
    document_id: "lost",
    policy_key: last.policyKey,
    context_name: "nowhere",
  });
  const { native } = await compare.same("the policies that are set", 200, at(all, operator));
  const listed = () => {
    const { items } = native.json<Listed>();
    return [items.length, items.filter(({ contextName }) => contextName === "nowhere").length];
  };
  expected(bench, "the policies that are set", native, listed, [policies.length + 1, 1]);
  await overviews(bench, "that is set", ({ current, upcoming }, { policyKey }, n) => {
    const held = current.source === "policy" && current.documentId === `current:${policyKey}`;
    return held && upcoming.length === (n % 2 === 0 ? 1 : 2);
  });

  // Every revision of one document, by their times and then by their numbers, which are no texts.
  const { policyKey, contextName } = last;
  for (const [n, tag, change] of [
    [90, "current", { recorded_at: ago(4 * day), value: JSON.stringify(oddValues[0]) }],
    [100, "current", { recorded_at: ago(4 * day), effective_until: ago(-day) }],
    [81, "current", { recorded_at: ago(3 * day), event_type: "created" }],
    [82, "next", {}],
  ] as const)
    for (const side of sides)
      await insert(bench.databases.on(side, contextName), history, {
        history_id: n,
        event_id: `evt_${n}`,
        document_id: `${tag}:${policyKey}`,
        policy_key: policyKey,
        event_type: "revised",
        actor_user_id: "usr_somebody",
        status: "inactive",
        value: "[]",
        effective_from: ago(10 * day),
        effective_until: null,
        recorded_at: ago(5 * day),
        ...change,
      });
  for (const [n, policy] of policies.entries())
    for (const tag of ["current", "next", n % 2 === 0 ? "ended" : "last"]) {
      const name = `the document ${tag} of ${policy.policyKey}`;
      const path = documentOf(policy.policyKey, `${tag}:${policy.policyKey}`);
      const { native: document } = await compare.same(name, 200, at(path, operator));
      const revisions = () => document.json<{ history: readonly Row[] }>().history.map(({ history_id }) => history_id);
      const right = policy !== last ? [] : tag === "current" ? ["81", "100", "90"] : tag === "next" ? ["82"] : [];
      expected(bench, name, document, revisions, right);
    }

  for (const [name, path] of [
    ["no such policy", one("parity.none")],
    ["a policy by another case", one(last.policyKey.toUpperCase())],
    ["a policy with a space", one(`%20${last.policyKey}`)],
    ["a policy that is not in the console", one(`${own}.parity`)],
    ["a document of no such policy", documentOf("parity.none", `current:${last.policyKey}`)],
    ["a document of another policy", documentOf(last.policyKey, `current:${first.policyKey}`)],
    ["a document that lies with another context", documentOf(last.policyKey, "lost")],
    ["no such document", documentOf(last.policyKey, "none")],
    ["a document of a policy that is not in the console", documentOf(last.policyKey, "strange")],
  ] as const)
    await compare.same(name, 404, at(path, operator));
  // The native host leaves a path with a zero to the TypeScript API.
  await compare.same("a policy nobody can name", 404, at(one("a%00"), operator), { relayed: true });
  await unread(bench, "a document nobody can name", at(documentOf(last.policyKey, "a%00"), operator), 500);
}

/** What the TypeScript API sets, whose rules the native host does not have. */
export async function revised(bench: Bench) {
  const { compare, at } = bench;
  await forget(bench);
  const policies = await known();
  for (const key of ["payments.wallet-funding-account-limits", "settlement.staging-proof-credit"]) {
    const { contextName, defaultValue: value } = policies.find(({ policyKey }) => policyKey === key)!;
    const set = async (when: string, body: Row, revisions: number, upcoming: number) => {
      const title = `${key} ${when}`;
      const ask = at(`${one(key)}/revisions`, operator, { method: "POST", body: { value, ...body } });
      const made = await compare.same(title, 201, ask, { relayed: true });
      await bench.sync(contextName, kept);
      const { native } = await compare.same(`${title}, as it is told`, 200, at(one(key), operator));
      expected(bench, title, native, () => native.json<Overview>().upcoming.length, upcoming);
      const path = (side: Side) => documentOf(key, String(made[side].json<Row>().id));
      const { native: document } = await compare.same(`${title}, whole`, 200, (side) => at(path(side), operator));
      const told = (answer: Answer) => answer.json<{ history: readonly Row[] }>().history.length;
      expected(bench, `${title}, whole`, document, () => told(document), revisions);
      await compare.same(`the policies when ${title}`, 200, at(all, operator));
    };
    await set("is set", { effectiveFrom: "2026-01-01T00:00:00Z" }, 1, 0);
    await set("is changed", { effectiveFrom: "2026-02-01T00:00:00+02:00" }, 2, 0);
    // The proof credit has one document, whatever it is from.
    const later = { effectiveFrom: "2031-01-01T00:00:00Z", effectiveUntil: "2032-01-01T00:00:00Z" };
    await set("is to change", later, contextName === "settlement" ? 3 : 1, 1);
  }
}

export async function callers(bench: Bench) {
  const [first] = await known();
  await everyCaller(bench, "platform-policy.view", [
    ["GET", all, 200],
    ["GET", one(first!.policyKey), 200],
    ["GET", one("parity.none"), 404],
    ["GET", documentOf(first!.policyKey, "none"), 404],
  ]);
}

/** A read that has to see an event waits for what Platform Operations projects of it, and for nothing else. */
export async function readAfterWrite(bench: Bench) {
  const [first] = await known();
  const those = [
    [all, 200],
    [one(first!.policyKey), 200],
    [documentOf(first!.policyKey, "none"), 404],
  ] as const;
  const ask = async (name: string, isBehind: boolean, source: string, seen: number) => {
    for (const [path, status] of those)
      await bench.compare.same(
        `${path} ${name}`,
        isBehind ? 503 : status,
        after(bench, path, { [source]: seen }, operator),
      );
  };
  await ask("before an event was applied", true, "inventory", noted.inventory);
  await applied(bench, own, "inventory", noted.inventory, [["support-inventory-hold-collision", 1]]);
  await ask("after it was applied", false, "inventory", noted.inventory);
  await ask("after an event nobody here follows", false, "pricing", 1);
}

/** A context whose policies cannot be read. */
export async function unreadable(bench: Bench) {
  const { compare, at } = bench;
  const policies = await known();
  const of = (context: string) => policies.find(({ contextName }) => contextName === context)!.policyKey;
  const fails = async (name: string, path: string) => {
    const { native } = await compare.same(name, 500, at(path, operator));
    const says = () => native.json<{ error: Row }>().error.message;
    expected(bench, name, native, says, "Internal server error.");
  };
  await run(bench, "discovery", `ALTER TABLE ${documents} RENAME TO put_away`);
  try {
    await fails("the policies while one context has none", all);
    await fails("a policy of that context", one(of("discovery")));
    await fails("a document of that context", documentOf(of("discovery"), "none"));
    await compare.same("a policy of another", 200, at(one(of("ordering")), operator));
  } finally {
    await run(bench, "discovery", `ALTER TABLE put_away RENAME TO ${documents}`);
  }
  await compare.same("the policies again", 200, at(all, operator));
}

/** Many who ask at once, each of whom reads eleven databases. */
export async function together(bench: Bench) {
  const asks = Array.from({ length: 32 }, () => bench.at(all, operator));
  await atOnce(bench, "the policies, asked by many", [200], asks);
}
