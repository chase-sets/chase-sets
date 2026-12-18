#!/usr/bin/env node
// Single entry point for operational evidence/readiness/canary scripts. Usage:
//
//   node ./scripts/ops.mjs <subcommand> [args...]
//   pnpm run ops <subcommand> [args...]
//
// Each subcommand maps to an existing standalone script in scripts/ and is
// executed in a child Node process, so every underlying script keeps working
// when invoked directly. Adding a new operational check means adding one row
// to SUBCOMMANDS below — not a new root package.json script.
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const scriptsDir = dirname(fileURLToPath(import.meta.url));

export const SUBCOMMANDS = {
  "browser:usability": {
    script: "browser-usability.mjs",
    description: "Prepare, adjudicate, and compare advisory goal-only browser probes.",
  },
  "design-system:raw-ui-budget": {
    script: "design-system-raw-ui-budget.mjs",
    description: "Ratcheted raw UI budgets for bounded-context and deployable consumers.",
  },
  "admin-workflows:qa-evidence": {
    script: "admin-workflows-qa-evidence.mjs",
    description: "Lint admin-workflows QA evidence for public redaction safety.",
  },
  "account-cart:consistency-probe": {
    script: "account-cart-consistency-probe.mjs",
    description: "Redacted account-cart post-write consistency probe evidence.",
  },
  "campaign:start-gate": {
    script: "campaign-start-gate.mjs",
    description: "Campaign-start checklist gate for the beta-signup surface.",
  },
  "design-system:regen": {
    script: "ds-regen.mjs",
    description: "Regenerate every generated design-system ledger in fixed order.",
  },
  "catalog:provider-refresh-status": {
    script: "catalog-provider-refresh-status.mjs",
    description: "Support-safe scheduled provider scope refresh health check for the catalog context.",
  },
  "staging-refresh:preflight": {
    script: "staging-refresh-preflight.mjs",
    description: "Read-only credential, Scrydex credit, set-matrix, and overlap gate for a staging refresh.",
  },
  "stripe:webhook-endpoint": {
    script: "stripe-webhook-endpoint.mjs",
    description:
      "Verify or create canonical Stripe Payments webhook endpoints, or repoint the exact legacy staging endpoint.",
  },
  "support:affected-line-decode-census": {
    script: "support-affected-line-decode-census.mjs",
    description:
      "Read-only census of stored Ordering line-amount and Payments payment events the native affected-line runner would stall on.",
  },
  "platform:policy-decode-census": {
    script: "platform-policy-decode-census.mjs",
    description:
      "Read-only census of stored policy document events in each adopting context that the native policy runner would stall on.",
  },
  "discovery:market-decode-census": {
    script: "discovery-market-decode-census.mjs",
    description:
      "Read-only census of stored market source events and Product Measure Publications that the native Discovery market runner would stall on.",
  },
  "catalog:production-completion-report": {
    script: "run-catalog-production-completion-report.mjs",
    description:
      "Reconcile a frozen Catalog completion manifest or deployed Catalog database facts and gate launch on completeness blockers.",
  },
  "credential:health": {
    script: "credential-health.mjs",
    description:
      "Collect secret metadata, check credential liveness, or classify credential health from the inventory.",
  },
  "credential:rotate": {
    script: "credential-rotate.mjs",
    description:
      "Validate a new assisted credential value, write it to one value group, and dispatch its proof workflows.",
  },
  "discovery:alert-notification-decode-census": {
    script: "discovery-alert-notification-decode-census.mjs",
    description:
      "Read-only census of stored Marketplace listing, offer and availability events the native product-alert notification runner would stall on.",
  },
  "discovery:alert-page-decode-census": {
    script: "discovery-alert-page-decode-census.mjs",
    description:
      "Read-only census of stored Discovery product-alert events the native alert-page runner would stall or quarantine.",
  },
  "discovery:category-decode-census": {
    script: "discovery-category-decode-census.mjs",
    description:
      "Read-only census of stored Catalog events by whether the native Discovery category decoder accepts them.",
  },
  "discovery:feed-row-decode-census": {
    script: "discovery-feed-row-decode-census.mjs",
    description:
      "Read-only census of stored Catalog events and Discovery listing facts rows the native Google Shopping feed-row runner would refuse.",
  },
  "discovery:item-detail-decode-census": {
    script: "discovery-item-detail-decode-census.mjs",
    description:
      "Read-only census of stored Catalog events and Discovery item-detail mirror rows the native item-detail runner would refuse.",
  },
  "discovery:offer-standing-decode-census": {
    script: "discovery-offer-standing-decode-census.mjs",
    description:
      "Read-only census of stored Marketplace availability events and Discovery offer rows the native offer-standing runner would stall on.",
  },
  "discovery:picker-decode-census": {
    script: "discovery-picker-decode-census.mjs",
    description:
      "Read-only census of stored Collections events by whether the native Discovery Saved List picker decoder accepts them.",
  },
  "discovery:search-decode-census": {
    script: "discovery-search-decode-census.mjs",
    description:
      "Read-only census of stored Catalog events by whether the native Discovery search decoder accepts them and their field-value shapes.",
  },
  "emergency-recovery:guide": {
    script: "emergency-recovery-guide.mjs",
    description: "Emergency recovery guide record for platform incidents.",
  },
  "google-shopping:crawl-posture-evidence": {
    script: "google-shopping-crawl-posture-evidence.mjs",
    description: "Google Shopping crawl posture evidence for the marketplace host.",
  },
  "google-shopping:launch-readiness-evidence": {
    script: "google-shopping-launch-readiness-evidence.mjs",
    description: "Google Shopping launch readiness gate evidence.",
  },
  "checkout:order-readiness-trace": {
    script: "checkout-order-readiness-trace.mjs",
    description: "Redacted staging checkout order-readiness trace for payment-start blockers.",
  },
  "guest-buy-now:freshness-probe": {
    script: "guest-buy-now-freshness-probe.mjs",
    description: "Guest buy-now freshness probe against a deployed environment.",
  },
  "inventory:channel-allocation-decode-census": {
    script: "inventory-channel-allocation-decode-census.mjs",
    description:
      "Read-only census of stored Inventory channel allocation events the native allocation runner would stall on or apply differently.",
  },
  "launch:go-no-go-gate": {
    script: "launch-go-no-go-gate.mjs",
    description: "Aggregate terminal launch-evidence go/no-go gate and recorded decision.",
  },
  "legal:review-packet": {
    script: "legal-review-packet.mjs",
    description:
      "Offline deterministic counsel review packet (stdout) or its retained-byte receipt (--receipt). Generates nothing else and claims no approval.",
  },
  "marketplace:checkout-fee-evidence": {
    script: "marketplace-checkout-fee-evidence.mjs",
    description: "Checkout fee policy approval evidence.",
  },
  "marketplace:easypost-refund-event-replay": {
    script: "easypost-refund-event-replay.mjs",
    description: "Replay EasyPost refund events into fulfillment.",
  },
  "marketplace:fulfillment-postage-evidence": {
    script: "marketplace-fulfillment-postage-evidence.mjs",
    description: "Fulfillment postage launch gate evidence.",
  },
  "marketplace:launch-supply-measurement": {
    script: "marketplace-launch-supply-measurement.mjs",
    description: "Measure launch supply coverage for the marketplace.",
  },
  "marketplace:production-env-commands": {
    script: "marketplace-production-env-commands.mjs",
    description: "Production environment variable commands from a production environment JSON record.",
  },
  "marketplace:production-env-snapshot": {
    script: "marketplace-production-env-snapshot.mjs",
    description: "Snapshot production environment variables for launch evidence.",
  },
  "marketplace:production-launch-readiness": {
    script: "marketplace-production-launch-readiness.mjs",
    description: "Production launch readiness gate from variables and secrets.",
  },
  "marketplace:production-proof-topology-evidence": {
    script: "marketplace-production-proof-topology-evidence.mjs",
    description: "Production proof topology evidence against the deployed host.",
  },
  "marketplace:promotion-evidence": {
    script: "marketplace-promotion-evidence.mjs",
    description:
      "Marketplace public promotion review evidence; requires the exact successful launch-mode copy audit record via --public-presence-copy-audit.",
  },
  "marketplace:provider-proof-status": {
    script: "marketplace-provider-proof-status.mjs",
    description: "Provider proof status report from payments/settlement/fulfillment data.",
  },
  "marketplace:public-presence-copy-audit": {
    script: "marketplace-public-presence-copy-audit.mjs",
    description:
      "Audit deployed public presence copy; launch mode additionally verifies the retained counsel packet and the full legal corpus.",
  },
  "marketplace:stripe-money-operations-evidence": {
    script: "marketplace-stripe-money-operations-evidence.mjs",
    description: "Stripe money operations launch gate evidence.",
  },
  "marketplace:tax-nexus-measurement": {
    script: "marketplace-tax-nexus-measurement.mjs",
    description: "Measure tax nexus exposure for the marketplace.",
  },
  "marketplace:tax-readiness-evidence": {
    script: "marketplace-tax-readiness-evidence.mjs",
    description: "Production tax readiness gate evidence.",
  },
  "marketplace:transactional-email-evidence": {
    script: "marketplace-transactional-email-evidence.mjs",
    description: "Transactional email launch gate evidence.",
  },
  "postage-policy:cleanup-evidence": {
    script: "postage-policy-cleanup-evidence.mjs",
    description: "Postage policy cleanup evidence from ordering/fulfillment data.",
  },
  "projection:hot-lag-evidence": {
    script: "projection-hot-lag-evidence.mjs",
    description: "Support-safe hot projection lag attribution evidence for projection worker pressure.",
  },
  "postgres:growth-evidence": {
    script: "postgres-growth-evidence.mjs",
    description: "Support-safe Postgres growth and relation-size evidence.",
  },
  "postgres:slow-query-digest": {
    script: "postgres-slow-query-digest.mjs",
    description: "Support-safe pg_stat_statements slow-query aggregate digest.",
  },
  "read-consistency:route-matrix-evidence": {
    script: "read-consistency-route-matrix-evidence.mjs",
    description: "Prometheus-backed read-consistency route matrix freshness evidence.",
  },
  "read-consistency:route-matrix-sampler": {
    script: "read-consistency-route-matrix-sampler.mjs",
    description: "Support-safe staging route-matrix sampler and blocker artifact.",
  },
  "read-consistency:route-matrix-deploy-window": {
    script: "read-consistency-route-matrix-deploy-window.mjs",
    description: "Support-safe staging route-matrix deploy-window state artifact.",
  },
  "push-wake:capacity-evidence": {
    script: "push-wake-capacity-evidence.mjs",
    description: "CI-safe push-wake connection budget and listener expansion evidence.",
  },
  "push-wake:load-evidence": {
    script: "push-wake-load-evidence.mjs",
    description: "No-secret budget evaluation for captured push-wake load artifacts.",
  },
  "pr-release:status": {
    script: "pr-release-status.mjs",
    description: "Render PR release status markdown.",
  },
  "release-health:ci-metadata": {
    script: "release-health-ci-metadata.mjs",
    description: "Release health CI metadata record.",
  },
  "release-health:delivery-health": {
    script: "release-health-delivery-health.mjs",
    description: "Rolling event- and stage-specific delivery-health SLIs.",
  },
  "release-health:flake-digest": {
    script: "release-health-flake-digest.mjs",
    description: "Weekly CI flake digest from GitHub Actions retry telemetry.",
  },
  "release-health:db-duration-drift": {
    script: "release-health-db-duration-drift.mjs",
    description: "Collect DB duration drift and explicitly pending baseline cohorts.",
  },
  "release-health:dependency-audit": {
    script: "release-health-dependency-audit.mjs",
    description: "Report high and critical production dependency advisories.",
  },
  "release-health:merge-group-failure-signatures": {
    script: "release-health-merge-group-failure-signatures.mjs",
    description: "Evaluate delivery failure signatures, canonical circuit issues, and lane holds.",
  },
  "release-health:queue-posture": {
    script: "release-health-queue-posture.mjs",
    description: "Read-only merge-queue ruleset posture against the checked-in release policy.",
  },
  "release-health:report": {
    script: "release-health-report.mjs",
    description: "Aggregate release health artifacts into a summary report.",
  },
  "release-lock:commands": {
    script: "release-lock-commands.mjs",
    description: "Release lock/unlock commands for an environment.",
  },
  "rollback:readiness": {
    script: "rollback-readiness.mjs",
    description: "Rollback readiness gate record.",
  },
  "wake:drills": {
    script: "staging-wake-drills.mjs",
    description: "Run staging wake recovery drills.",
  },
  "wake:mixed-version-drill": {
    script: "staging-mixed-version-wake-drill.mjs",
    description: "Evaluate staging mixed-version wake drill evidence.",
  },
  "worktree:add": {
    script: "worktree-add.mjs",
    description: "Add a pooled worktree with strict name/branch validation.",
  },
};

export const ROOT_SCRIPT_COMMANDS = {
  "setup:worktree": "Install workspace dependencies for the current worktree.",
  "dev:bootstrap": "Prepare the local sandbox databases and runtime state.",
  dev: "Start the full local sandbox system.",
  "dev:down": "Stop this worktree's local sandbox.",
  "dev:db:refresh": "Recreate this worktree's local databases and bootstrap again.",
  "sandbox:doctor": "Print active sandbox ports, URLs, and health hints.",
  "sandbox:clean": "Remove this worktree's sandbox containers and volumes.",
  "test:scripts": "Run repository script/tooling tests.",
  "test:structure": "Run architecture and structure guardrail tests.",
  "test:typecheck:watch": "Watch TypeScript coverage for repository test files.",
  typecheck: "Run no-any plus TypeScript checks.",
  "typecheck:watch": "Watch TypeScript coverage for repository source files.",
  "verify:static": "Run formatting, static checks, structure checks, and script tests.",
  "replay:projection": "Inspect or rebuild deployable projection groups.",
  "smoke:platform": "Run platform smoke checks for deployed hosts.",
  "wake:drills": "Run staging wake recovery drills.",
  "wake:mixed-version-drill": "Run staging mixed-version wake drills.",
  "stripe:money-smoke": "Run Stripe money smoke evidence tooling.",
};

export function renderHelp() {
  const names = Object.keys(SUBCOMMANDS).sort();
  const width = Math.max(...names.map((name) => name.length));
  const rootScriptNames = Object.keys(ROOT_SCRIPT_COMMANDS).sort();
  const rootScriptWidth = Math.max(...rootScriptNames.map((name) => name.length));
  const lines = [
    "Usage: node ./scripts/ops.mjs <subcommand> [args...]",
    "",
    "Operational evidence/readiness/canary commands. Arguments after the",
    "subcommand are passed through to the underlying script unchanged.",
    "",
    "Subcommands:",
    ...names.map((name) => `  ${name.padEnd(width)}  ${SUBCOMMANDS[name].description}`),
    "",
    "Root pnpm scripts:",
    ...rootScriptNames.map((name) => `  pnpm run ${name.padEnd(rootScriptWidth)}  ${ROOT_SCRIPT_COMMANDS[name]}`),
    "",
    "Run `node ./scripts/ops.mjs help` to show this list.",
  ];
  return lines.join("\n");
}

export function parseOpsArgs(argv) {
  const args = [...argv];
  // pnpm/npm compatibility: tolerate `pnpm run ops -- <subcommand> -- <args>`.
  if (args[0] === "--") {
    args.shift();
  }
  const subcommand = args.shift() ?? null;
  if (args[0] === "--") {
    args.shift();
  }
  return { subcommand, args };
}

function runSubcommand(entry, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(scriptsDir, entry.script), ...args], {
      stdio: "inherit",
    });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      resolve(signal ? 1 : (code ?? 0));
    });
  });
}

async function main(argv) {
  const { subcommand, args } = parseOpsArgs(argv);

  if (subcommand === null) {
    console.error(renderHelp());
    return 2;
  }
  if (subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
    console.log(renderHelp());
    return 0;
  }

  const entry = SUBCOMMANDS[subcommand];
  if (!entry) {
    console.error(`Unknown ops subcommand: ${subcommand}\n`);
    console.error(renderHelp());
    return 2;
  }

  try {
    return await runSubcommand(entry, args);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}
