#!/usr/bin/env node
// Runs the guest and account Buy Now probes against the release just deployed to staging and decides
// whether that release may go on. It imports only Node built-ins because Platform Deploy extracts this
// one file from the workflow's commit; the probe itself comes from the release in the workspace.
import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const FLOWS = ["guest", "account"];

function noBuyableItem(env) {
  const search = env.GUEST_BUY_NOW_PROBE_SEARCH_QUERY
    ? `the search "${env.GUEST_BUY_NOW_PROBE_SEARCH_QUERY}"`
    : "the probe's search";
  return (
    `Nothing can be bought on staging for ${search}. This points to the test data and is not by itself a sign of a ` +
    "broken release. If a matching listing is sold out, its seller has to set a new quantity. " +
    "platform-staging-representative-commerce-state.yml makes listings for recently changed items that have none; " +
    "it does not put a sold-out listing back on sale. Then dispatch Platform Deploy for main or wait for the next " +
    "merge. If staging does have a matching listing for sale, look at the projections of Discovery and of Ordering's supply."
  );
}

function runProbe(args, { cwd }) {
  const result = spawnSync("pnpm", ["run", "guest-buy-now:freshness-probe", "--", ...args], { cwd, stdio: "inherit" });
  return result.error?.code ?? result.status ?? result.signal;
}

// A probe that leaves no readable evidence has shown nothing, so its flow counts as a stop below.
function readEvidence(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8")) ?? {};
  } catch {
    return {};
  }
}

function timestamp(now) {
  return now()
    .toISOString()
    .replace(/\.\d{3}Z$/, "Z");
}

export function runStagingBuyNowProbes(env, { root, probe = runProbe, now = () => new Date(), io = process } = {}) {
  for (const [name, value] of Object.entries({
    "the workspace of the deployed release": root,
    ADMIN_DOMAIN: env.ADMIN_DOMAIN,
    MARKETPLACE_DOMAIN: env.MARKETPLACE_DOMAIN,
  })) {
    if (!value) {
      io.stderr.write(`Staging Buy Now freshness probes require ${name}.\n`);
      return 1;
    }
  }

  const runKey = `${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`;
  const startedAt = timestamp(now);
  // Both flows run before either is judged, so a stopped release still shows the state of each.
  const runs = FLOWS.map((flow) => {
    const correlationId = `github-${runKey}-${flow}`;
    const out = `artifacts/release-health/${flow}-buy-now-freshness-probe.json`;
    const path = join(root, out);
    // Only what this run writes may count as evidence.
    rmSync(path, { force: true });
    const exit = probe(
      [
        ...["--environment", "staging", "--flow", flow],
        ...["--base-url", `https://${env.MARKETPLACE_DOMAIN}`, "--admin-base-url", `https://${env.ADMIN_DOMAIN}`],
        ...(flow === "guest" ? ["--guest-email", `guest-buy-now-probe+${runKey}@chasesets.test`] : []),
        ...["--diagnostic-correlation-id", correlationId, "--out", out],
      ],
      { cwd: root },
    );
    return { flow, correlationId, exit, path };
  });
  const completedAt = timestamp(now);

  const results = runs.map(({ path, ...run }) => {
    const evidence = readEvidence(path);
    return {
      ...run,
      finalState: evidence.finalState ?? "unknown",
      decision: evidence.promotionDecision ?? "abort",
      failureReason: evidence.failureReason ?? "unknown",
      readyLatencyMs: evidence.readyLatencyMs ?? "unknown",
    };
  });

  const failed = results.some(({ exit, decision }) => exit !== 0 || decision === "abort");
  const soldOut = results.some(({ failureReason }) => failureReason === "no-buyable-item") ? noBuyableItem(env) : null;
  const warned = !failed && results.some(({ decision }) => decision === "warn");
  const outputs = {
    started_at: startedAt,
    completed_at: completedAt,
    result: failed ? "failure" : "success",
    promotion_decision: failed ? "abort" : warned ? "warn" : "promote",
    ...Object.fromEntries(results.map(({ flow, failureReason }) => [`${flow}_failure_reason`, failureReason])),
  };
  appendFileSync(
    env.GITHUB_OUTPUT,
    Object.entries(outputs)
      .map(([name, value]) => `${name}=${value}\n`)
      .join(""),
  );
  appendFileSync(
    env.GITHUB_STEP_SUMMARY,
    [
      "## Staging Buy Now freshness probes",
      "",
      "| Flow | Final state | Promotion decision | Failure reason | Ready latency (ms) | Correlation id |",
      "| --- | --- | --- | --- | --- | --- |",
      ...results.map(
        ({ flow, finalState, decision, failureReason, readyLatencyMs, correlationId }) =>
          `| ${[flow, finalState, decision, failureReason, readyLatencyMs, correlationId].join(" | ")} |`,
      ),
      "",
      "How to read this: docs/runbooks/guest-buy-now-freshness-probe.md.",
      ...(soldOut ? ["", `**${soldOut}**`] : []),
      ...(warned
        ? [
            "",
            "WARNING: a flow became ready later than its limit but ended in a safe state. This does not stop the release.",
          ]
        : []),
      "",
    ].join("\n"),
  );

  if (failed) {
    const exits = results.map(({ flow, exit }) => `${flow} exit ${exit}`).join(", ");
    io.stderr.write(`Staging Buy Now freshness probes stopped the release (${exits}).\n`);
    if (soldOut) io.stderr.write(`${soldOut}\n`);
    return 1;
  }
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  process.exitCode = runStagingBuyNowProbes(process.env, { root: process.argv[2] });
}
