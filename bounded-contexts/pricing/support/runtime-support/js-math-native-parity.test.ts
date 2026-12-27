import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import { describe, expect, it } from "vitest";

// The absolute path of the maths crate's built `pricing_js_math_parity` example.
const binary = process.env.PRICING_JS_MATH_PARITY_BINARY ?? "";
const COUNT = 1_000_000;

/** A golden-ratio walk: even over the unit interval, with every bit of a double's fraction in use. */
const unit = (index: number) => ((index + 1) * 0.6180339887498949) % 1;

type Case = Readonly<{
  name: string;
  /** What call `index` is given. */
  given: (index: number) => readonly [x: number, y?: number];
  answer: (x: number, y: number) => number;
}>;

const cases: readonly Case[] = [
  {
    name: "exp",
    given: (index) => [(unit(index) - 0.5) * [1, 10, 80, 1_400][index % 4]!],
    answer: (x) => Math.exp(x),
  },
  {
    name: "log",
    given: (index) => {
      const at = unit(index);
      // Prices, ranks, probabilities, neighbours of 1, and every exponent a double has.
      const kinds = [at * 1_000, 1 + Math.floor(at * 5_000), at, 1 + (at - 0.5) / 100_000];
      return [kinds[index % 5] ?? at * 2 ** ((index % 2_098) - 1_074)];
    },
    answer: (x) => Math.log(x),
  },
  {
    name: "pow",
    given: (index) => {
      const at = unit(index);
      // Any power, halvings, and the steps of a logarithmic scale.
      if (index % 4 === 0) return [at * 4, (unit(index + 7) - 0.5) * 60];
      return index % 4 === 1 ? [1 + at * 3_650, (1 + (index % 22)) / 23] : [0.5, at * [1, 40, 1_100][index % 3]!];
    },
    answer: (x, y) => x ** y,
  },
];

describe.skipIf(!binary)("the native JavaScript maths", () => {
  it.each(cases)("answers $name as this Node does, to the last bit", ({ name, given, answer }) => {
    assert(isAbsolute(binary), "Use the absolute path of the locked maths example.");
    const calls = Array.from({ length: COUNT }, (_, index) => given(index));
    const output = execFileSync(binary, [name], {
      input: Float64Array.from(calls.flat() as number[]),
      env: {},
      timeout: 60_000,
      maxBuffer: COUNT * Float64Array.BYTES_PER_ELEMENT,
    });
    const answers = new Float64Array(output.buffer.slice(output.byteOffset, output.byteOffset + output.byteLength));
    expect(answers.length).toBe(COUNT);
    const differing = calls.filter(([x, y = 0], index) => !Object.is(answers[index], answer(x, y)));
    expect(differing.slice(0, 5), `${differing.length} of ${COUNT} differ`).toEqual([]);
  });
});
