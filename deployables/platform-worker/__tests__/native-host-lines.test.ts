import { expect, it } from "vitest";

import { nativeHostLines } from "../src/native-host-lines";

const line = (text: string, fields: Record<string, unknown> = {}) =>
  `${JSON.stringify({ level: "warn", type: "native-host.noted", text, missed: 0, ...fields })}\n`;

function reading() {
  const logged: unknown[][] = [];
  const log = (level: string) => (_message: string, fields?: Record<string, unknown>) => {
    logged.push([level, fields?.type, fields?.said ?? fields?.lines]);
  };
  let at = 0;
  const lines = nativeHostLines({ info: log("info"), warn: log("warn"), error: log("error") }, () => at);
  return { ...lines, logged, passes: (ms: number) => (at += ms) };
}

it("logs each line of the host once, wherever its output is cut", () => {
  const { read, end, logged } = reading();
  const said = line("[channels] a\nb") + line("serving", { level: "error", type: "native-host.failed" });
  for (const at of said) read(at);
  read(line("fine", { level: "info" }).trimEnd());
  end();
  expect(logged).toEqual([
    ["warn", "native-host.noted", "[channels] a\nb"],
    ["error", "native-host.failed", "serving"],
    ["info", "native-host.noted", "fine"],
  ]);
});

it("never repeats what was not written for the log", () => {
  const { read, end, logged } = reading();
  read("postgresql://user:secret@host/db\n[1]\nnull\n");
  read(line("secret", { type: "other" }));
  read(line("secret", { level: "debug" }));
  read(line("x".repeat(20_000)));
  read("x".repeat(20_000));
  read(`secret\n${line("after")}`);
  read("secret");
  end();
  expect(JSON.stringify(logged)).not.toContain("secret");
  expect(logged.map(([, type]) => type)).toEqual([
    ...Array.from({ length: 7 }, () => "native-host.unread"),
    "native-host.noted",
    "native-host.unread",
  ]);
});

it("logs so many lines a minute and tells how many it left out", () => {
  const { read, end, logged, passes } = reading();
  for (let n = 0; n < 65; n += 1) read(line(String(n)));
  expect(logged).toHaveLength(60);
  read(line("serving", { level: "error", type: "native-host.failed" }));
  expect(logged.pop()).toEqual(["error", "native-host.failed", "serving"]);
  passes(60_000);
  read(line("next", { missed: 3 }));
  expect(logged.slice(60)).toEqual([
    ["warn", "native-host.left_out", 8],
    ["warn", "native-host.noted", "next"],
  ]);
  for (let n = 0; n < 60; n += 1) read(line(String(n)));
  end();
  expect(logged.at(-1)).toEqual(["warn", "native-host.left_out", 1]);
});
