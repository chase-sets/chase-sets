import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { faultsOfPod, prove, question, readProcesses, readRefusals } from "./native-api-alone-proof.mjs";

const pod = (change = {}) => ({
  metadata: { name: "api-1" },
  spec: { containers: [{ name: "platform-api-native", resources: { limits: { memory: "160Mi" } } }] },
  status: { containerStatuses: [{ restartCount: 0 }] },
  ...change,
});
const line = (type, method, route, reason) =>
  `2027-01-02T06:01:31Z  INFO observe: Told. \u001b[3mtype\u001b[0m\u001b[2m=\u001b[0m"platform-api.native.${type}" ` +
  `\u001b[3mmethod\u001b[0m\u001b[2m=\u001b[0m"${method}" route="${route}" reason="${reason}"`;

/** A cluster with these pods, whose containers print and log this. */
const cluster =
  ({ pods = [pod()], processes = "host\npeak 104857600\n", log = "" }) =>
  (args) =>
    ({ get: () => JSON.stringify({ items: pods }), exec: () => processes, logs: () => log })[args[0]]();
const proved = (change) => prove({ namespace: "preview-1", release: "release-1" }, cluster(change));

describe("the proof that a preview's API runs without Node", () => {
  it("passes a pod with the native host alone, and tells its memory", () => {
    expect(proved({})).toEqual({
      lines: [
        "api-1: most memory 100 MiB, limit 160Mi",
        "api-1: runs the native host alone, which refused no route of the API",
      ],
      faults: [],
    });
  });

  it("fails without a pod, and passes over one that is going", () => {
    expect(proved({ pods: [] }).faults).toEqual(["there is no pod of the API"]);
    const going = pod({ metadata: { name: "api-0", deletionTimestamp: "2027-01-02T06:01:31Z" } });
    expect(proved({ pods: [going] }).faults).toEqual(["there is no pod of the API"]);
  });

  it("fails for any other container, also one that has ended or was added later", () => {
    const own = { name: "platform-api-native" };
    for (const spec of [
      { containers: [{ name: "platform-api" }, own] },
      { containers: [own], initContainers: [{ name: "first" }] },
      { containers: [own], ephemeralContainers: [{ name: "debug" }] },
      { containers: [{ name: "platform-api" }] },
    ]) {
      expect(faultsOfPod(pod({ spec }))).toEqual([expect.stringContaining("it holds ")]);
    }
    expect(faultsOfPod(pod({ spec: { containers: [own], shareProcessNamespace: true } }))).toHaveLength(1);
    expect(faultsOfPod(pod({ status: { containerStatuses: [{ restartCount: 2 }] } }))).toEqual([
      "it was restarted 2 times",
    ]);
  });

  it("fails for any other program, for one it can't read, and where the host is missing", () => {
    for (const other of ["node", "sh", "unread"]) {
      const { faults } = proved({ processes: `host\nother ${other}\npeak 1\n` });
      expect(faults).toEqual([`api-1: it also runs ${other}`]);
    }
    expect(proved({ processes: "" })).toMatchObject({
      faults: ["api-1: the native host was not among its processes"],
      lines: ["api-1: most memory not known, limit 160Mi"],
    });
  });

  it("fails for a route that was refused or relayed, and only tells an address that nobody has", () => {
    const log = [
      line("relay-refused", "POST", "/api/payments/provider/webhooks", "setting"),
      line("relay-refused", "POST", "/api/payments/provider/webhooks", "setting"),
      line("unknown-address", "GET", "none", "no-rule"),
      line("unknown-address", "GET", "/mcp/*", "no-rule"),
      line("relay-refused", "GET", "none", "unclear-path"),
      line("relayed", "GET", "none", "no-rule"),
      line("handed-back", "GET", "/api/other", "setting"),
    ].join("\n");
    expect(readRefusals(log)).toEqual({
      refused: [
        { method: "POST", route: "/api/payments/provider/webhooks", reason: "setting", count: 2 },
        { method: "GET", route: "none", reason: "relayed", count: 1 },
      ],
      unknown: [
        { method: "GET", route: "none", reason: "no-rule", count: 1 },
        { method: "GET", route: "/mcp/*", reason: "no-rule", count: 1 },
        { method: "GET", route: "none", reason: "unclear-path", count: 1 },
      ],
    });
    expect(proved({ log }).faults).toEqual([
      "api-1: it did not answer POST /api/payments/provider/webhooks (setting), count 2",
      "api-1: it did not answer GET none (relayed), count 1",
    ]);
    const unclear = proved({ log: line("relay-refused", "GET", "none", "unclear-path") });
    expect(unclear.faults).toEqual([]);
    expect(unclear.lines).toContain("api-1: was asked for what is no route that it knows: GET none (unclear-path)");
  });

  it.skipIf(process.platform !== "linux")("asks a container in words its shell understands", () => {
    const asked = spawnSync("sh", ["-c", question], { encoding: "utf8" });
    expect(asked.status, asked.stderr).toBe(0);
    // This test runs in Node, which the answer has to show. The shell that asks is left out.
    const own = readFileSync(`/proc/${process.pid}/comm`, "utf8").trim();
    expect(readProcesses(asked.stdout)).toMatchObject({ runsHost: false, others: expect.arrayContaining([own]) });

    // A program is known by its file and not by its name.
    const itself = question.replace("/usr/local/bin/chase-sets-platform-api", () => '"$PROGRAM"');
    const env = { ...process.env, PROGRAM: process.execPath };
    const known = spawnSync("sh", ["-c", itself], { encoding: "utf8", env });
    expect(readProcesses(known.stdout).runsHost).toBe(true);
  });
});
