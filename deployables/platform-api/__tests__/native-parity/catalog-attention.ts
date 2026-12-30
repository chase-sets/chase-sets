import { everyCaller, type Bench } from "./bench";
import { changing } from "./catalog-changes";

const commands = "/attention-queue/commands";
const until = "2090-01-05T10:00:00.000Z";
type Body = Readonly<Record<string, unknown>>;

/** What each command lacks, or has too much of. */
const wrong: readonly unknown[] = [
  "{",
  "",
  "[]",
  "7",
  '"a"',
  {},
  { intent: null, itemKey: "parity:1" },
  { intent: "Dismiss", itemKey: "parity:1" },
  { intent: ["restore", "restore"], itemKey: "parity:1" },
  { intent: "restore" },
  { intent: "restore", itemKey: " \n" },
  { intent: "restore", itemKey: [] },
  { intent: "dismiss", itemKey: "parity:1", reason: "a" },
  { intent: "dismiss", itemKey: "parity:1", kind: "merge", reason: "a" },
  { intent: "dismiss", itemKey: "parity:1", kind: " import-job", reason: "a" },
  { intent: "dismiss", itemKey: "parity:1", kind: ["import-job"], reason: "a" },
  { intent: "dismiss", itemKey: "parity:1", kind: "import-job" },
  { intent: "dismiss", itemKey: "parity:1", kind: "import-job", reason: "\t" },
  { intent: "defer", itemKey: "parity:1", kind: "import-job", deferHours: 1 },
];
/** Neither a time nor hours that lie ahead. */
const timeless: readonly Body[] = [
  {},
  { deferredUntil: null, deferHours: null },
  { deferredUntil: 4_000_000_000_000 },
  { deferredUntil: "soon" },
  { deferredUntil: "", deferHours: "" },
  { deferHours: 0 },
  { deferHours: -1 },
  { deferHours: "a day" },
  { deferHours: [1, 2] },
  { deferHours: {} },
  { deferHours: "1e999" },
];

export async function parked(bench: Bench) {
  const change = changing(bench);
  const does = (name: string, body: unknown, status = 200, more = {}) =>
    change(`attention: ${name}`, status, ["POST", commands], body, more);
  await everyCaller(bench, "catalog.manage", [["POST", commands, 400]]);
  for (const [n, body] of wrong.entries()) await does(`wrong ${n}`, body, 400);
  const parks = (intent: string, itemKey: string, more: Body) => ({ intent, itemKey, kind: "import-job", ...more });
  for (const [n, more] of timeless.entries())
    await does(`no time ${n}`, parks("defer", "parity:1", { reason: "a", ...more }), 400);

  for (const kind of [
    "unmapped-scope",
    "merge-conflict",
    "provider-health",
    "alias-candidate",
    "stale-scope-sync",
    "missing-required-field",
  ])
    await does(`dismissed: ${kind}`, { ...parks("dismiss", `parity:${kind}`, { reason: "a" }), kind });

  await does("restored before it is parked", { intent: "restore", itemKey: "parity:1" });
  await does("dismissed", parks(" dismiss ", " parity:1 ", { reason: " Not now \n", more: 1 }));
  await does("dismissed again", parks("dismiss", "parity:1", { reason: "Not now" }));
  await does("dismissed again at the other host", parks("dismiss", "parity:1", { reason: "Not now" }), 200, {
    door: "back",
  });
  await does("dismissed for another reason", parks("dismiss", "parity:1", { reason: "caf\u00e9 \ud83c\udccf" }));
  await does("put off", parks("defer", "parity:1", { reason: "a", deferredUntil: until }));
  await does("put off again for another reason", parks("defer", "parity:1", { reason: "b", deferredUntil: until }));
  for (const at of [
    "2090-01-05T10:00:00+02:00",
    "2090-01-05T10:00:00.1239Z",
    "2090-01-05T10:00",
    "2090-01-05T10:00Z",
    "2090-01-05T10:00+02:00",
    "2090-01-05",
  ])
    await does(`put off until ${at}`, parks("defer", "parity:1", { reason: "a", deferredUntil: at, deferHours: 1 }));
  for (const hours of [4, 48, " 4 ", [4], "0x30"])
    await does(
      `put off for ${JSON.stringify(hours)} hours`,
      parks("defer", "parity:1", { reason: "a", deferHours: hours }),
    );
  await does(
    "put off for hours, by a time that is none",
    parks("defer", "parity:1", { reason: 7, deferredUntil: "soon", deferHours: 4 }),
  );
  await does("restored", { intent: "restore", itemKey: "parity:1" });
  await does("restored again", { intent: "restore", itemKey: "parity:1" });
  for (const itemKey of [7, true, ["a", "b"], "a/b?c=\u00e9", "x".repeat(300)])
    await does(`dismissed: ${JSON.stringify(itemKey).slice(0, 20)}`, {
      ...parks("dismiss", "", { reason: "a" }),
      itemKey,
    });

  // What only TypeScript reads as a time, and what no request ought to say.
  const alone = (name: string, side: "typescript" | "native", status: number, more: Body) =>
    bench.compare.alone(
      `attention: ${name}`,
      side,
      bench.at(commands, "platform admin", {
        method: "POST",
        body: parks("defer", "parity:odd", { reason: "a", ...more }),
      }),
      "front",
      status,
    );
  await alone("a day in words", "native", 400, { deferredUntil: "5 Jan 2090", deferHours: 1 });
  await alone("hours without an end", "native", 400, { deferHours: 1e9 });
  await bench.compare.same("attention: a command that is read", 404, bench.at(commands, "platform admin"), {
    relayed: true,
  });
}
