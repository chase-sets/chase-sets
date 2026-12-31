import { expect, it } from "vitest";
import { decodedReceiptText } from "./decoded-receipt-text";

it("tells every key and value of a receipt as it reads decoded, at any depth", () => {
  const deep = JSON.parse(`${'{"a":'.repeat(500)}"last"${"}".repeat(500)}`);
  const { keys, texts } = decodedReceiptText({
    'Key"one': ["Back\\slash", { note: "New\nLine", count: 7 }, null, true],
    deep,
  });

  expect(new Set(keys)).toEqual(new Set(['Key"one', "note", "count", "deep", "a"]));
  for (const text of ['Key"one', "Back\\slash", "New\nLine", "7", "last"]) expect(texts).toContain(text);
});
