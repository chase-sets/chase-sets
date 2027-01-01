import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NO_BUYABLE_ITEM_FAILURE_REASON } from "./guest-buy-now-freshness-probe.mjs";
import { runStagingBuyNowProbes } from "./staging-buy-now-probes.mjs";

const passed = JSON.stringify({
  finalState: "pass",
  promotionDecision: "promote",
  failureReason: null,
  readyLatencyMs: 3954,
});
const late = JSON.stringify({
  finalState: "temporary",
  promotionDecision: "warn",
  failureReason: "ready-slo-exceeded",
  readyLatencyMs: 12_000,
});
const broken = JSON.stringify({
  finalState: "fail",
  promotionDecision: "abort",
  failureReason: "permanent-not-found",
  readyLatencyMs: null,
});
const evidencePath = (flow) => `artifacts/release-health/${flow}-buy-now-freshness-probe.json`;

describe("staging Buy Now probes", () => {
  let root;
  let env;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "staging-buy-now-probes-"));
    mkdirSync(join(root, "artifacts/release-health"), { recursive: true });
    env = {
      ADMIN_DOMAIN: "admin.example.test",
      MARKETPLACE_DOMAIN: "marketplace.example.test",
      GITHUB_RUN_ID: "42",
      GITHUB_RUN_ATTEMPT: "2",
      GITHUB_OUTPUT: join(root, "output"),
      GITHUB_STEP_SUMMARY: join(root, "summary.md"),
    };
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function run({ guest = [0, passed], account = [0, passed], environment = env, workspace = root } = {}) {
    const calls = [];
    let stderr = "";
    const times = [new Date("2026-12-25T21:00:00.123Z"), new Date("2026-12-25T21:00:26.999Z")];
    const status = runStagingBuyNowProbes(environment, {
      root: workspace,
      now: () => times.shift(),
      io: { stderr: { write: (text) => (stderr += text) } },
      probe: (args, options) => {
        calls.push({ args, options });
        const flow = args[args.indexOf("--flow") + 1];
        const [exit, evidence] = { guest, account }[flow];
        if (evidence !== null) writeFileSync(join(root, evidencePath(flow)), evidence);
        return exit;
      },
    });
    return { status, calls, stderr };
  }

  const outputs = () => readFileSync(env.GITHUB_OUTPUT, "utf8");
  const summary = () => readFileSync(env.GITHUB_STEP_SUMMARY, "utf8");

  it("probes both flows in the deployed release and lets a healthy one go on", () => {
    const result = run();

    expect(result).toMatchObject({ status: 0, stderr: "" });
    const target = ["--base-url", "https://marketplace.example.test", "--admin-base-url", "https://admin.example.test"];
    expect(result.calls).toEqual([
      {
        args: [
          ...["--environment", "staging", "--flow", "guest", ...target],
          ...["--guest-email", "guest-buy-now-probe+42-2@chasesets.test"],
          ...["--diagnostic-correlation-id", "github-42-2-guest", "--out", evidencePath("guest")],
        ],
        options: { cwd: root },
      },
      {
        args: [
          ...["--environment", "staging", "--flow", "account", ...target],
          ...["--diagnostic-correlation-id", "github-42-2-account", "--out", evidencePath("account")],
        ],
        options: { cwd: root },
      },
    ]);
    expect(outputs()).toBe(
      [
        "started_at=2026-12-25T21:00:00Z",
        "completed_at=2026-12-25T21:00:26Z",
        "result=success",
        "promotion_decision=promote",
        "guest_failure_reason=unknown",
        "account_failure_reason=unknown",
        "",
      ].join("\n"),
    );
    expect(summary()).toBe(
      [
        "## Staging Buy Now freshness probes",
        "",
        "| Flow | Final state | Promotion decision | Failure reason | Ready latency (ms) | Correlation id |",
        "| --- | --- | --- | --- | --- | --- |",
        "| guest | pass | promote | unknown | 3954 | github-42-2-guest |",
        "| account | pass | promote | unknown | 3954 | github-42-2-account |",
        "",
        "How to read this: docs/runbooks/guest-buy-now-freshness-probe.md.",
        "",
      ].join("\n"),
    );
  });

  it.each(["guest", "account"])("lets the release go on with a warning when the %s flow is late but safe", (flow) => {
    expect(run({ [flow]: [0, late] }).status).toBe(0);
    expect(outputs()).toContain("result=success\npromotion_decision=warn\n");
    expect(outputs()).toContain(`${flow}_failure_reason=ready-slo-exceeded\n`);
    expect(summary()).toContain("WARNING: a flow became ready later than its limit");
  });

  it.each([
    ["the guest flow fails", { guest: [1, broken] }, "guest exit 1, account exit 0"],
    ["the account flow fails", { account: [1, broken] }, "guest exit 0, account exit 1"],
    [
      "a flow fails while the other is late",
      { guest: [0, late], account: [1, broken] },
      "guest exit 0, account exit 1",
    ],
    ["a probe cannot start", { guest: [2, null] }, "guest exit 2, account exit 0"],
    ["a probe is killed after it wrote a passing result", { guest: ["SIGKILL", passed] }, "guest exit SIGKILL"],
    ["a probe leaves no evidence", { account: [0, null] }, "guest exit 0, account exit 0"],
    ["a probe leaves an empty file", { account: [0, ""] }, "guest exit 0, account exit 0"],
    ["a probe leaves a damaged file", { account: [0, passed.slice(0, -1)] }, "guest exit 0, account exit 0"],
    ["a probe leaves a file without a result", { account: [0, "null"] }, "guest exit 0, account exit 0"],
  ])("stops the release when %s, after probing both flows", (_case, flows, message) => {
    const result = run(flows);

    expect(result.status).toBe(1);
    expect(result.calls).toHaveLength(2);
    expect(result.stderr).toContain(message);
    expect(outputs()).toContain("result=failure\npromotion_decision=abort\n");
    expect(summary()).not.toContain("WARNING");
  });

  it.each(["guest", "account"])("names the search and the ways on when the %s flow finds nothing to buy", (flow) => {
    const soldOut = JSON.stringify({
      finalState: "fail",
      promotionDecision: "abort",
      failureReason: NO_BUYABLE_ITEM_FAILURE_REASON,
      readyLatencyMs: null,
    });
    const environment = { ...env, GUEST_BUY_NOW_PROBE_SEARCH_QUERY: "test card" };
    const result = run({ [flow]: [1, soldOut], environment });

    expect(result.status).toBe(1);
    expect(outputs()).toContain(`${flow}_failure_reason=no-buyable-item\n`);
    for (const text of [result.stderr, summary()]) {
      expect(text).toContain('Nothing can be bought on staging for the search "test card".');
      expect(text).toContain("points to the test data and is not by itself a sign of a broken release");
      expect(text).toContain("its seller has to set a new quantity");
      expect(text).toContain("platform-staging-representative-commerce-state.yml makes listings for recently changed");
      expect(text).toContain("it does not put a sold-out listing back on sale");
      expect(text).toContain("the projections of Discovery and of Ordering's supply");
    }
  });

  it("does not speak of the test item when a flow fails for another reason", () => {
    const result = run({ guest: [1, broken] });

    expect(result.stderr + summary()).not.toContain("Nothing can be bought");
  });

  it("does not count evidence left from an earlier run", () => {
    writeFileSync(join(root, evidencePath("account")), passed);

    expect(run({ account: [0, null] }).status).toBe(1);
    expect(outputs()).toContain("promotion_decision=abort\n");
  });

  it("reports a flow without evidence as unknown", () => {
    run({ guest: [2, null] });

    expect(outputs()).toContain("guest_failure_reason=unknown\n");
    expect(summary()).toContain("| guest | unknown | abort | unknown | unknown | github-42-2-guest |");
  });

  it.each(["ADMIN_DOMAIN", "MARKETPLACE_DOMAIN"])("refuses to probe without %s", (name) => {
    const result = run({ environment: { ...env, [name]: "" } });

    expect(result).toMatchObject({ status: 1, calls: [] });
    expect(result.stderr).toContain(name);
  });

  // An entry point that does nothing would exit 0 and let an unprobed release go on.
  function runCommand({ workspace = [root], pnpm, path = process.env.PATH } = {}) {
    const prober = join(root, "prober");
    mkdirSync(prober);
    if (pnpm) writeFileSync(join(prober, "pnpm"), `#!/bin/sh\n${pnpm}\n`, { mode: 0o755 });
    return spawnSync(process.execPath, [resolve("scripts/staging-buy-now-probes.mjs"), ...workspace], {
      cwd: prober,
      env: { ...env, GUEST_BUY_NOW_PROBE_ATTEMPTS: "3", PATH: `${prober}:${path}` },
      encoding: "utf8",
    });
  }

  it("refuses when it runs as a command without a workspace", () => {
    const result = runCommand({ workspace: [] });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("the workspace of the deployed release");
  });

  it("stops the release, with its outputs and summary, when no probe can start", () => {
    const result = runCommand({ path: "" });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("guest exit ENOENT, account exit ENOENT");
    expect(outputs()).toContain("result=failure\npromotion_decision=abort\n");
    expect(summary()).toContain("| account | unknown | abort |");
  });

  // The stand-in pnpm is a shell script, which Windows cannot start by that name.
  it.skipIf(process.platform === "win32").each([
    ["passes", "exit 0", 0],
    ["fails", "exit 1", 1],
  ])("runs the workspace's probe from another folder and %s with it", (_case, end, status) => {
    const result = runCommand({
      pnpm: `echo "$1 $2 $3 attempts=$GUEST_BUY_NOW_PROBE_ATTEMPTS" >> calls
for out; do :; done
echo '${status ? broken : passed}' > "$out"
${end}`,
    });

    expect(result.status).toBe(status);
    expect(readFileSync(join(root, "calls"), "utf8")).toBe(
      "run guest-buy-now:freshness-probe -- attempts=3\n".repeat(2),
    );
    expect(outputs()).toContain(`result=${status ? "failure" : "success"}\n`);
  });
});
