import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { expect } from "vitest";

const BATCH = 500;

/** Asks a native crate's built parity example, which answers each line of JSON with one of its own. */
export function askNative(binary: string, requests: readonly unknown[]): unknown[] {
  assert(isAbsolute(binary), "Use the absolute path of the locked parity example.");
  const answers = execFileSync(binary, [], {
    input: requests.map((request) => `${JSON.stringify(request)}\n`).join(""),
    encoding: "utf8",
    env: {},
    timeout: 300_000,
    maxBuffer: 1024 ** 3,
  })
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as unknown);
  assert.equal(answers.length, requests.length);
  return answers;
}

/** Every value of a union, which the type checker keeps complete. */
export const every = <Value extends string>(prefix: string, values: Readonly<Record<Value, true>>): string[] =>
  Object.keys(values).map((value) => `${prefix} ${value}`);

/**
 * Compares a parity example's answers with the TypeScript's, for what `draw` makes of `count` seeds from `firstSeed`
 * on, and returns what the answers reached.
 */
export async function compareDrawn<Drawn, Answer>(
  options: Readonly<{
    binary: string;
    firstSeed: number;
    count: number;
    draw: (seed: number) => Drawn;
    request: (drawn: Drawn) => unknown;
    answer: (drawn: Drawn) => Answer | Promise<Answer>;
    reached: (answer: Answer, drawn: Drawn) => Iterable<string>;
  }>,
): Promise<ReadonlySet<string>> {
  const { binary, firstSeed, count, draw, request, answer, reached } = options;
  const seen = new Set<string>();
  const differing: Readonly<{ seed: number; expected: unknown; actual: unknown }>[] = [];
  for (let start = 0; start < count; start += BATCH) {
    const seeds = Array.from({ length: Math.min(BATCH, count - start) }, (_, index) => firstSeed + start + index);
    const all = seeds.map(draw);
    const answers = askNative(binary, all.map(request));
    for (const [index, drawn] of all.entries()) {
      const own = await answer(drawn);
      for (const outcome of reached(own, drawn)) seen.add(outcome);
      const expected = JSON.parse(JSON.stringify(own)) as unknown;
      if (!isDeepStrictEqual(answers[index], expected))
        differing.push({ seed: seeds[index]!, expected, actual: answers[index] });
    }
  }
  const [first] = differing;
  if (first)
    expect(
      first.actual,
      `${differing.length} of ${count} differ, by seed: ${differing.slice(0, 20).map(({ seed }) => seed)}`,
    ).toEqual(first.expected);
  return seen;
}
