/**
 * RFC 8259 JSON parsing that refuses duplicate object keys after escape decoding. `JSON.parse`
 * keeps the last duplicate, so a body such as {"ok":false,"ok":true} would read as success; a
 * provider acknowledgement must mean exactly one thing, so any duplicate at any depth is refused.
 */
export class StrictJsonError extends Error {
  constructor(readonly code: "invalid" | "duplicate-key" | "too-deep") {
    super(`strict-json-${code}`);
  }
}

const escapes: Readonly<Record<string, string>> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};
const numberPattern = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

export function parseStrictJson(text: string, maxDepth = 32): unknown {
  let index = 0;
  const fail = (code: StrictJsonError["code"] = "invalid"): never => {
    throw new StrictJsonError(code);
  };
  const space = () => {
    while (index < text.length && " \t\n\r".includes(text[index]!)) index += 1;
  };
  const string = (): string => {
    if (text[index] !== '"') fail();
    index += 1;
    let out = "";
    for (;;) {
      if (index >= text.length) fail();
      const character = text[index]!;
      if (character === '"') {
        index += 1;
        return out;
      }
      if (character.charCodeAt(0) < 0x20) fail();
      if (character !== "\\") {
        out += character;
        index += 1;
        continue;
      }
      const escape = text[index + 1];
      index += 2;
      if (escape === "u") {
        const hex = text.slice(index, index + 4);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail();
        out += String.fromCharCode(Number.parseInt(hex, 16));
        index += 4;
      } else if (escape !== undefined && Object.hasOwn(escapes, escape)) out += escapes[escape];
      else fail();
    }
  };
  const literal = (word: string, value: unknown) => {
    if (!text.startsWith(word, index)) fail();
    index += word.length;
    return value;
  };
  const value = (depth: number): unknown => {
    space();
    const character = text[index];
    if (character === "{" || character === "[") {
      if (depth >= maxDepth) fail("too-deep");
      index += 1;
      space();
      if (character === "[") {
        const items: unknown[] = [];
        if (text[index] === "]") {
          index += 1;
          return items;
        }
        for (;;) {
          items.push(value(depth + 1));
          space();
          if (text[index] === "]") {
            index += 1;
            return items;
          }
          if (text[index] !== ",") fail();
          index += 1;
        }
      }
      const object: Record<string, unknown> = {};
      const keys = new Set<string>();
      if (text[index] === "}") {
        index += 1;
        return object;
      }
      for (;;) {
        space();
        const key = string();
        if (keys.has(key)) fail("duplicate-key");
        keys.add(key);
        space();
        if (text[index] !== ":") fail();
        index += 1;
        // defineProperty keeps a "__proto__" key as data instead of changing the prototype.
        Object.defineProperty(object, key, {
          value: value(depth + 1),
          enumerable: true,
          writable: true,
          configurable: true,
        });
        space();
        if (text[index] === "}") {
          index += 1;
          return object;
        }
        if (text[index] !== ",") fail();
        index += 1;
      }
    }
    if (character === '"') return string();
    if (character === "t") return literal("true", true);
    if (character === "f") return literal("false", false);
    if (character === "n") return literal("null", null);
    numberPattern.lastIndex = index;
    const match = numberPattern.exec(text);
    if (!match) return fail();
    index += match[0].length;
    return Number(match[0]);
  };
  const result = value(0);
  space();
  if (index !== text.length) fail();
  return result;
}
