import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "@chase-sets/typescript-compiler-api";
import { describe, expect, it } from "vitest";

const scanRoots = ["bounded-contexts", "contracts", "deployables", "infrastructure", "packages", "scripts"];
const ignoredDirectories = new Set([".git", ".turbo", "artifacts", "build", "coverage", "dist", "node_modules"]);
const sourceExtensions = new Set([".js", ".mjs", ".ts", ".tsx"]);
const ignoredFilePatterns = [
  /\.test\.[cm]?[jt]sx?$/,
  /\.config\.[cm]?[jt]s$/,
  /\.generated\./,
  // Extracted test-support harnesses fake the database client, so their
  // pg_notify/LISTEN strings are fixtures, not runtime primitive use.
  /-test-harness\.[cm]?[jt]sx?$/,
];

const workSignalPrimitivePatterns = [
  /\bpg_notify\b/i,
  /\bcreatePostgresRealtimeWakeSignal\b/,
  /\bquery\s*\(\s*(?:`|"|')\s*(?:LISTEN|UNLISTEN)\b/,
];

// Durable-job event notifications/waits, same-job work-unit notifications,
// realtime outbox wake emission, and the platform-api realtime SSE wake
// signal migrated onto the composite primitives (#1248/#1238), so they no
// longer appear here. The remaining direct users are the composite owner
// itself plus two reviewed exceptions.
const approvedDirectWorkSignalPrimitiveFiles = {
  "infrastructure/event-core-postgres/event-store.ts": {
    owner: "event-core-postgres",
    reason:
      "Owns the lower-level after-commit event-store wake notification emission for #1219; the worker-owned relay consumes these composite-compatible envelopes in #1242, and the emission stays direct until the envelope helpers can move to a shared package without an event-core-postgres -> platform-runtime cycle.",
  },
  "infrastructure/platform-runtime/projection-wake-relay.ts": {
    owner: "platform-runtime",
    reason:
      "Owns the worker-owned source-context LISTEN runtime for #1242; this is the approved relay implementation that prevents every API/worker process from listening to every source database.",
  },
  "infrastructure/platform-runtime/work-signal-composite.ts": {
    owner: "platform-runtime",
    reason:
      "Owns the supported composite Postgres notification emission and listener/waiter primitives; other direct uses must migrate here or carry a tracked exception.",
  },
};

describe("platform work-signal primitive guardrail", () => {
  it("keeps platform control-plane reads on the control pool when work signals split", () => {
    const platformApiMain = readFileSync(path.resolve("deployables/platform-api/src/main.ts"), "utf8");

    expect(platformApiMain).toMatch(/createPostgresPlatformControlPlane\s*\(\s*pools\.control\b/);
    expect(platformApiMain).not.toMatch(/createPostgresPlatformControlPlane\s*\(\s*pools\.workSignal\b/);
  });

  it("requires direct notification and listener primitives to have a composite migration disposition", () => {
    const findings = collectWorkSignalPrimitiveFiles().filter((file) => {
      return !approvedDirectWorkSignalPrimitiveFiles[file];
    });

    expect(findings).toEqual([]);
  });

  // LISTEN on a PgBouncer transaction pool loses notifications and pins a server backend (#12534).
  it("keeps the exact inventory of LISTEN sites, each owner checking the transaction-pooled marker", () => {
    const sources = collectSourceFiles().map((file) => ({ file, content: readFileSync(path.resolve(file), "utf8") }));

    expect(findListenSiteViolations(sources)).toEqual([]);

    const pool = readFileSync(path.resolve("infrastructure/event-core-postgres/pool.ts"), "utf8");
    expect(pool).toMatch(/isTransactionPooledDatabaseUrl\(connectionString\)\) markTransactionPooledPgPool\(pool\)/);
  });

  it("reports a second LISTEN in an approved owner, a new owner and an unguarded owner", () => {
    const relayFile = "infrastructure/platform-runtime/projection-wake-relay.ts";
    const relay = readFileSync(path.resolve(relayFile), "utf8");
    const composite = {
      file: "infrastructure/platform-runtime/work-signal-composite.ts",
      content: readFileSync(path.resolve("infrastructure/platform-runtime/work-signal-composite.ts"), "utf8"),
    };

    expect(
      findListenSiteViolations([
        composite,
        { file: relayFile, content: `${relay}\nawait pool.query("LISTEN review_probe");\n` },
      ]),
    ).toEqual([`${relayFile}: 2 LISTEN sites, approved 1`]);
    expect(
      findListenSiteViolations([
        composite,
        { file: relayFile, content: relay },
        { file: "infrastructure/platform-runtime/probe.ts", content: "await db.query(`listen ${channel}`);" },
      ]),
    ).toEqual(["infrastructure/platform-runtime/probe.ts: 1 LISTEN sites, approved 0"]);
    expect(
      findListenSiteViolations([
        composite,
        { file: relayFile, content: relay.replaceAll("isTransactionPooledPgPool(", "isDirectPool(") },
      ]),
    ).toEqual([`${relayFile}: issues LISTEN without checking isTransactionPooledPgPool`]);
  });

  it("keeps the API's work-signal queries pooled and its direct pool for its two LISTEN waiters only", () => {
    const file = "deployables/platform-api/src/main.ts";
    const content = readFileSync(path.resolve(file), "utf8");
    expect(content, file).toMatch(
      /createPostgresPlatformControlPlane\(\s*pools\.control,\s*\{[^}]*notificationWaiterPool:\s*pools\.workSignal\b/,
    );
    expect(content, file).toMatch(/createPostgresWorkSignalStore\(\s*pools\.control,/);
    expect(content.match(/\w+:\s*pools\.workSignal\b/g), file).toEqual([
      "notificationWaiterPool: pools.workSignal",
      "readinessListenerPool: pools.workSignal",
    ]);
    expect(content.match(/pools\.workSignal\b/g), file).toHaveLength(2);
  });

  // The API caps each context's direct waiter pool at the listeners it can hold at once
  // (CONTEXT_WAITER_POOL_MAX in deployables/platform-api/src/database-pools.ts). Each durable-job
  // store that waits holds one. Before adding a line here, raise that context's cap and the
  // connection budget; a listener beyond the cap never connects and its caller silently polls.
  it("keeps the exact inventory of context stores that listen on a direct waiter pool", () => {
    const uses = (pattern) =>
      Object.fromEntries(
        collectSourceFiles()
          .filter((file) => file.startsWith("bounded-contexts/"))
          .map((file) => [file, readFileSync(path.resolve(file), "utf8").match(pattern)?.length ?? 0])
          .filter(([, count]) => count > 0),
      );
    // Every line that hands the pool on, leaving out optional type members.
    expect(uses(/^.*\bnotificationWaiterPool\b(?!\?).*$/gm)).toEqual({
      // Bulk review, merge candidate, integration and sync run stores; only two of them wait.
      "bounded-contexts/catalog/features/source-observations/api/runtime.ts": 4,
      "bounded-contexts/catalog/support/authoring-support/services.ts": 1,
      "bounded-contexts/inventory/features/import-batches/api/runtime.ts": 1,
      "bounded-contexts/inventory/support/runtime-support/services.ts": 1,
    });
    // A store connects its listener on its first wait, so a new wait in either feature is a new listener.
    expect(
      Object.fromEntries(
        Object.entries(uses(/\.waitForEvents\(/g)).filter(([file]) =>
          /\/features\/(?:source-observations|import-batches)\//.test(file),
        ),
      ),
    ).toEqual({
      "bounded-contexts/catalog/features/source-observations/api/source-observation-bulk-review-job-runtime.ts": 1,
      "bounded-contexts/catalog/features/source-observations/api/source-observation-integration-job-runtime.ts": 1,
      "bounded-contexts/inventory/features/import-batches/api/runtime.ts": 1,
    });
    expect(uses(/\bcreatePostgresWorkSignalWaiter\b|\bcreateRealtimeOutboxWakeSignal\b/g)).toEqual({});
  });

  it("keeps the worker's work-signal queries pooled and its direct pool for the dispatcher LISTEN only", () => {
    const file = "deployables/platform-worker/src/main.ts";
    const content = readFileSync(path.resolve(file), "utf8");
    const pools = readFileSync(path.resolve("deployables/platform-worker/src/database-pools.ts"), "utf8");
    // The worker never waits on projection-operation events, so its control plane takes no
    // direct waiter and the store runs on the pooled control pool.
    expect(content, file).toMatch(
      /createPostgresPlatformControlPlane\(\s*pools\.control,\s*\{\s*lifecycle:\s*runtimeLifecycle,?\s*\}\)/,
    );
    expect(content, file).toMatch(/createPostgresWorkSignalStore\(\s*pools\.control,/);
    expect(content, file).not.toMatch(/notificationWaiterPool|pools\.workSignal\b/);
    // The dedicated direct pool: one connection, created once, and used only as the dispatcher's
    // listener pool and in shutdown.
    expect(pools).toMatch(/export const WORKER_WORK_SIGNAL_LISTENER_POOL_MAX = 1;/);
    expect(pools).toMatch(
      /createPgPool\(config\.workSignalDatabaseUrl \?\? config\.controlDatabaseUrl, \{\s*max: WORKER_WORK_SIGNAL_LISTENER_POOL_MAX,/,
    );
    expect(content.match(/createWorkSignalListenerPool\(/g), file).toHaveLength(1);
    const normalized = content.replace(/\s+/g, " ");
    expect(normalized.match(/\bworkSignalListenerPool\b/g), file).toHaveLength(3);
    for (const use of [
      "const workSignalListenerPool = createWorkSignalListenerPool(config);",
      "listenerPool: workSignalListenerPool,",
      "closePlatformWorkerPools({ ...pools, workSignalListenerPool })",
    ]) {
      expect(normalized, use).toContain(use);
    }
  });

  it("keeps the approved direct primitive inventory current and owned", () => {
    for (const [file, approval] of Object.entries(approvedDirectWorkSignalPrimitiveFiles)) {
      const absolutePath = path.resolve(file);
      expect(existsSync(absolutePath), `${file} should still exist`).toBe(true);
      expect(approval.owner, `${file} approval must name an owner`).toMatch(/\S/);
      expect(approval.reason, `${file} approval must explain migration or exception disposition`).toMatch(/\S/);

      const content = readFileSync(absolutePath, "utf8");
      expect(containsWorkSignalPrimitive(content), `${file} should still contain a guarded primitive`).toBe(true);
    }
  });
});

function collectWorkSignalPrimitiveFiles() {
  const files = [];

  for (const root of scanRoots) {
    walk(root, files);
  }

  return files
    .filter((file) => {
      const content = readFileSync(path.resolve(file), "utf8");
      return containsWorkSignalPrimitive(content);
    })
    .sort();
}

// Every literal LISTEN statement, by owner. A new site, or another one in an approved owner, must be added here
// with a transaction-pooled marker check in front of it.
const approvedListenSiteCounts = {
  "infrastructure/platform-runtime/projection-wake-relay.ts": 1,
  "infrastructure/platform-runtime/work-signal-composite.ts": 1,
};

function collectSourceFiles() {
  const files = [];
  for (const root of scanRoots) {
    walk(root, files);
  }
  return files.sort();
}

function findListenSiteViolations(sources) {
  const violations = [];
  const seen = new Set();

  for (const { file, content } of sources) {
    const count = countListenLiterals(file, content);
    const approved = approvedListenSiteCounts[file] ?? 0;
    if (count > 0 || approved > 0) seen.add(file);
    if (count !== approved) {
      violations.push(`${file}: ${count} LISTEN sites, approved ${approved}`);
    } else if (count > 0 && !/\bisTransactionPooledPgPool\s*\(/.test(content)) {
      violations.push(`${file}: issues LISTEN without checking isTransactionPooledPgPool`);
    }
  }
  for (const file of Object.keys(approvedListenSiteCounts)) {
    if (!seen.has(file)) violations.push(`${file}: approved LISTEN owner is missing`);
  }

  return violations;
}

// Counts string and template literals whose SQL starts with LISTEN and a channel (any case), so a statement built in
// a variable or a template still counts. UNLISTEN and a bare "listen" argument (the Stripe CLI) do not.
function countListenLiterals(file, content) {
  if (!/[`"']\s*listen\s/i.test(content)) {
    return 0;
  }

  let count = 0;
  const visit = (node) => {
    const text =
      ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)
        ? node.text
        : ts.isTemplateExpression(node)
          ? node.head.text
          : null;
    if (text !== null && /^\s*LISTEN\s/i.test(text)) {
      count += 1;
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, content, ts.ScriptTarget.Latest, false));
  return count;
}

function containsWorkSignalPrimitive(content) {
  return workSignalPrimitivePatterns.some((pattern) => pattern.test(content));
}

function walk(relativeDirectory, files) {
  const absoluteDirectory = path.resolve(relativeDirectory);

  if (!existsSync(absoluteDirectory)) {
    return;
  }

  for (const entry of readdirSync(absoluteDirectory)) {
    if (ignoredDirectories.has(entry)) {
      continue;
    }

    const absoluteEntry = path.join(absoluteDirectory, entry);
    const relativeEntry = path.relative(process.cwd(), absoluteEntry).replaceAll(path.sep, "/");
    const stats = statSync(absoluteEntry);

    if (stats.isDirectory()) {
      walk(relativeEntry, files);
      continue;
    }

    if (!stats.isFile()) {
      continue;
    }

    if (!sourceExtensions.has(path.extname(entry))) {
      continue;
    }

    if (ignoredFilePatterns.some((pattern) => pattern.test(entry))) {
      continue;
    }

    files.push(relativeEntry);
  }
}
