import { sameKept } from "./agent-call-logs";
import { call, expected, same } from "./agent-calls";
import type { Bench } from "./bench";
import type { CallerName } from "./callers";
import type { Answers, Ask } from "./compare";

export type Row = Readonly<Record<string, unknown>>;

export const invalid = "Invalid MCP tool arguments.";
export const internal = "Internal server error.";
export const nobody = "An authenticated actor is required.";
/** All that somebody is told who asks for what is the operators'. */
export const unavailable = "This MCP capability is not available to the authenticated actor.";

const selling = ["listings:read", "listings:write", "dev.ucp.shopping.checkout:manage"];
/** Whom each agent acts for, by a caller who may do the same, and what it was granted. */
const agents: Readonly<Partial<Record<CallerName, readonly [member: CallerName, scopes: readonly string[]]>>> = {
  agent: ["owner", ["account:read"]],
  "agent of payouts only": ["owner", ["payouts:read"]],
  "agent of the catalog only": ["owner", ["catalog:read"]],
  "platform admin's agent of the catalog only": ["platform admin", ["catalog:read"]],
  "agent that sells": ["owner", selling],
  "agent that sells for one whose email is not verified": ["member by Google", selling],
};

/**
 * An agent that lacks a scope its member could give it is told to ask for it, as one is told who is nobody. Any of
 * the `wanted` ones will do.
 */
export function statusOf({ fixture }: Bench, name: string, permission: string, ...wanted: readonly string[]) {
  const { may } = fixture.callers[name as CallerName];
  if (may === null) return 401;
  const [member, scopes] = agents[name as CallerName] ?? [];
  if (member === undefined || scopes === undefined) return 200;
  // Where no scope would do, there is none to ask for.
  if (wanted.length === 0 || wanted.some((scope) => scopes.includes(scope))) return 200;
  return fixture.callers[member].may?.includes(permission) ? 401 : 200;
}

/** What a tool tells, or the parsed text of an address. */
export function content({ native }: Answers): Row | undefined {
  type Result = Readonly<{ structuredContent?: Row; contents?: readonly Readonly<{ text: string }>[] }>;
  const { result } = native.json<Readonly<{ result?: Result }>>();
  const text = result?.contents?.[0]?.text;
  return result?.structuredContent ?? (text === undefined ? undefined : (JSON.parse(text) as Row));
}

/** Both sides answer the same, and it is refused in those `words`, or not at all. */
export async function said(bench: Bench, its: string, ask: Ask, words: string | null) {
  const answers = await same(bench.compare, its, 200, ask);
  expected(bench, its, answers, words);
  return answers;
}

/** Notes what is told where it is not `right`. */
export function is(bench: Bench, its: string, told: unknown, right: unknown) {
  const [has, wanted] = [JSON.stringify(told), JSON.stringify(right)];
  bench.compare.note(its, has === wanted ? null : `has ${has}, not ${wanted}`);
}

export const counts = (page: unknown) => {
  const { items, total, count } = (page ?? {}) as Readonly<{ items?: readonly Row[]; total?: number; count?: number }>;
  return [items?.length, total, count];
};

/** What does not fit the schema of a tool whose arguments `fit` do. */
export async function misfitting(bench: Bench, tools: Readonly<Record<string, Row>>, headers: Ask["headers"]) {
  for (const [tool, fit] of Object.entries(tools)) {
    for (const given of [
      undefined,
      null,
      [],
      "a",
      {},
      { ...fit, more: 1 },
      { ...fit, accountId: 5 },
      { ...fit, limit: "3" },
      { ...fit, limit: null },
      { ...fit, limit: 1.5 },
      { ...fit, offset: "0" },
      { ...fit, side: "neither" },
      { ...fit, view: "all" },
    ]) {
      const its = `${tool} given ${JSON.stringify(given)}`;
      const answers = await same(bench.compare, its, 200, call(tool, given, headers));
      const { result } = answers.native.json<Readonly<{ result?: Readonly<{ content?: readonly Row[] }> }>>();
      bench.compare.note(its, String(result?.content?.[0]?.text).startsWith(invalid) ? null : "is taken as it is");
    }
    await sameKept(bench, `what was kept of misfits of ${tool}`, 13);
  }
}

/** Limits and offsets a list with so many rows takes or refuses, with how many of them each tells. */
export const pagesOf = (total: number, most: number): readonly (readonly [Row, string | readonly number[]])[] => {
  const page = (count: number) => [count, total, count];
  return [
    [{ limit: 2 }, page(2)],
    [{ limit: 2, offset: total - 1 }, page(1)],
    [{ offset: total }, page(0)],
    [{ limit: 1000 }, page(Math.min(total, most))],
    [{ limit: 1e300 }, page(Math.min(total, most))],
    [{ limit: 1, offset: 9_007_199_254_740_992 }, page(0)],
    [{ limit: 0 }, "limit must be a positive integer."],
    [{ limit: -1, offset: -1 }, "limit must be a positive integer."],
    [{ offset: -1 }, "offset must be a non-negative integer."],
  ];
};
