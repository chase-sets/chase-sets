import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { previewPostgresDemand } from "./lib/browser-e2e-postgres-demand.mjs";
import {
  buildPlatformHelmPreviewValues,
  doksWorkerCategoryHostEnv,
  doksWorkerSearchHostEnv,
  nativeApiPreviewHost,
} from "./render-platform-helm-values.mjs";
import { repoRoot } from "./lib/repo.mjs";

const runtimeValuesPath = "infrastructure/helm/platform/runtime-values.json";
const readSource = (file) => readFileSync(path.join(repoRoot, file), "utf8");
const withRuntimeValues = (mutate) => (file) => {
  if (file !== runtimeValuesPath) return readSource(file);
  const values = JSON.parse(readSource(file));
  mutate(values);
  return JSON.stringify(values);
};
const withSource = (target, edit) => (file) => (file === target ? edit(readSource(file)) : readSource(file));
const envEntry = (values, component, name) => values.components[component].env.find((entry) => entry.name === name);
const sum = (rows) => rows.reduce((total, row) => total + row.max, 0);
// A web service outside the connection inventory, with no database env of its own.
const syntheticWeb = ({ replicas = 1 } = {}) => ({
  enabled: true,
  kind: "service",
  replicas,
  command: "node synthetic-web.js",
  env: [{ name: "PORT", value: "8080" }],
});

describe("preview Postgres connection demand (#10022)", () => {
  it("admits every connection the preview workloads can open", () => {
    const { inventory, phaseDemand, demand, settings } = previewPostgresDemand();
    const reservations = settings.superuser_reserved_connections + settings.reserved_connections;
    const usable = settings.max_connections - reservations;
    const fits = (capacity) => capacity - reservations >= demand + 8;
    const evidence = `${JSON.stringify({ inventory, phaseDemand, demand, settings, usable, margin: usable - demand }, null, 2)}\n`;
    const evidenceDirectory = path.join(repoRoot, "artifacts", "preview-postgres");
    mkdirSync(evidenceDirectory, { recursive: true });
    writeFileSync(path.join(evidenceDirectory, "connection-demand.json"), evidence);
    process.stdout.write(evidence);

    expect(fits(settings.max_connections)).toBe(true);
    expect(usable - demand).toBeGreaterThanOrEqual(8);
    expect(settings.max_connections).toBe(50 * Math.ceil((demand + reservations + 8) / 50));
    expect(fits(100)).toBe(false);
    expect(fits(demand + reservations - 1)).toBe(false);
  });

  it("inventories each preview process from its rendered pool maximum, deduping aliases only within a process", () => {
    const { inventory, phaseDemand, demand } = previewPostgresDemand();
    const values = JSON.parse(readSource(runtimeValuesPath));
    const renderedMaximum = (component) => Number(envEntry(values, component, "DATABASE_POOL_MAX").value);
    const rows = (process, reason) =>
      inventory.filter((row) => row.process === process && (!reason || row.reason === reason));

    expect([...new Set(inventory.map((row) => row.process))].sort()).toEqual([
      "platform-api",
      "platform-api-native",
      "platform-bootstrap",
      "platform-worker",
      "preview-postgres snapshot",
    ]);
    for (const process of ["platform-api", "platform-worker"]) {
      const pools = rows(process, "context + control pools");
      expect(pools.every((row) => row.max === renderedMaximum(process))).toBe(true);
      // Waiter and work-signal URLs alias their context/control database inside the process.
      expect(new Set(pools.map((row) => row.pool)).size).toBe(pools.length);
    }
    const apiPools = new Set(rows("platform-api", "context + control pools").map((row) => row.pool));
    const workerPools = rows("platform-worker", "context + control pools").map((row) => row.pool);
    expect(workerPools.filter((pool) => apiPools.has(pool)).length).toBeGreaterThan(0);
    // The serving API factory's separate Pending Registration lock pool: its cap, on the Auth database and identity.
    const lockPools = rows("platform-api", "Pending Registration lock pool");
    expect(lockPools).toEqual([expect.objectContaining({ phase: "runtime", max: 2 })]);
    expect(apiPools.has(lockPools[0].pool)).toBe(true);
    expect(lockPools[0].pool).toMatch(/_auth$/);
    // Each pool beside the worker registry carries its own factory's provenance and cap.
    const poolsPath = "deployables/platform-worker/src/database-pools.ts";
    const factoryLine = (name) =>
      `${poolsPath}:${
        readSource(poolsPath)
          .split(/\r?\n/)
          .findIndex((line) => line.includes(`export function ${name}(`)) + 1
      }`;
    expect(rows("platform-worker", "settlement schema bootstrap beside the worker pools")).toEqual([
      expect.objectContaining({
        max: 1,
        pool: "cs_preview_settlement@chase_sets_preview_settlement",
        source: factoryLine("createSettlementBootstrapPool"),
      }),
    ]);
    expect(rows("platform-worker", "wake push dispatcher listener")).toEqual([
      expect.objectContaining({
        phase: "runtime",
        max: 1,
        pool: "cs_preview_control@chase_sets_preview_control",
        source: factoryLine("createWorkSignalListenerPool"),
      }),
    ]);
    expect(rows("platform-bootstrap").every((row) => row.phase === "bootstrap")).toBe(true);
    expect(inventory.filter((row) => row.reason === "projection wake relay listener")).toEqual([]);
    expect(inventory.some((row) => /scenario/i.test(row.process))).toBe(false);
    expect(inventory.every((row) => /^[\w./-]+(?::\d+)?$/.test(row.source))).toBe(true);
    expect(phaseDemand).toEqual({
      bootstrap: sum(inventory.filter((row) => row.phase === "bootstrap")),
      runtime: sum(inventory.filter((row) => row.phase === "runtime")),
    });
    expect(demand).toBe(phaseDemand.runtime);
  });

  it("counts the native Discovery host's direct sessions beside the worker's pools", () => {
    const { inventory } = previewPostgresDemand();
    const host = inventory.filter((row) => row.reason === "native Discovery host sessions");
    expect(host.map(({ process, phase, max, pool }) => ({ process, phase, max, pool }))).toEqual([
      { process: "platform-worker", phase: "runtime", max: 2, pool: "cs_preview_catalog@chase_sets_preview_catalog" },
      {
        process: "platform-worker",
        phase: "runtime",
        max: 2,
        pool: "cs_preview_discovery@chase_sets_preview_discovery",
      },
      { process: "platform-worker", phase: "runtime", max: 2, pool: "cs_preview_control@chase_sets_preview_control" },
    ]);
    expect(sum(host)).toBe(6);
    // The demand renders the worker as values.preview.yaml does: the base env plus the host's entries.
    const base = JSON.parse(readSource(runtimeValuesPath)).components["platform-worker"].env;
    const hostEnv = [...doksWorkerCategoryHostEnv, ...doksWorkerSearchHostEnv];
    expect([...base.filter((entry) => !hostEnv.some((item) => item.name === entry.name)), ...hostEnv]).toEqual(
      buildPlatformHelmPreviewValues().components["platform-worker"].env,
    );
  });

  it("counts a pool of the API's size for each database its native host opens", () => {
    const { inventory } = previewPostgresDemand();
    const maximum = Number(
      envEntry(JSON.parse(readSource(runtimeValuesPath)), "platform-api", "DATABASE_POOL_MAX").value,
    );
    const { componentEnv } = nativeApiPreviewHost.nativeHost;
    const databases = componentEnv.filter((name) => name.startsWith("DATABASE_URL_"));
    const opened = inventory.filter((row) => row.process === "platform-api-native");
    const pools = opened.filter((row) => row.reason === "native API host pools");
    const names = [...databases.map((name) => name.slice(13).toLowerCase()), "control"];
    expect(pools.map(({ pool }) => pool).sort()).toEqual(
      names.map((name) => `cs_preview_${name}@chase_sets_preview_${name}`).sort(),
    );
    expect(pools.every((row) => row.phase === "runtime" && row.max === maximum)).toBe(true);
    // Open streams and calls of agents' tools have a pool of their own beside the one of the control database.
    expect(opened.filter((row) => !pools.includes(row)).map(({ pool, max }) => [pool, max])).toEqual([
      ["cs_preview_control@chase_sets_preview_control", Math.floor(maximum / 3)],
    ]);
  });

  it("refuses a native host that serves the picker until its Collections sessions are counted", () => {
    const readSource = withRuntimeValues((values) => {
      values.components["platform-worker"].env.push({ name: "WORKER_DISCOVERY_PICKER_HOST", value: "native" });
    });
    expect(() => previewPostgresDemand({ readSource })).toThrow(
      "Preview native Discovery host serves the picker, whose Collections sessions are not counted.",
    );
  });

  it("raises demand for a distinct pool or a larger rendered maximum, not for an alias", () => {
    const baseline = previewPostgresDemand();
    const added = previewPostgresDemand({
      readSource: withSource("deployables/platform-worker/src/database-pools.ts", (source) =>
        source.replace(
          "return createContextPools(platformWorkerPoolRegistry, config);",
          'createPgPool("postgresql://synthetic@localhost/synthetic_distinct", { max: 7 }); return createContextPools(platformWorkerPoolRegistry, config);',
        ),
      ),
    });
    expect(added.demand).toBe(baseline.demand + 7);
    const largerListener = previewPostgresDemand({
      readSource: withSource("deployables/platform-worker/src/database-pools.ts", (source) =>
        source.replace("WORKER_WORK_SIGNAL_LISTENER_POOL_MAX = 1;", "WORKER_WORK_SIGNAL_LISTENER_POOL_MAX = 2;"),
      ),
    });
    expect(largerListener.demand).toBe(baseline.demand + 1);
    expect(() =>
      previewPostgresDemand({
        readSource: withSource(
          "deployables/platform-worker/src/database-pools.ts",
          (source) =>
            `${source}\nexport function createSyntheticPool(config: PlatformWorkerConfig) {\n  return createPgPool(config.controlDatabaseUrl, { max: 3 });\n}\n`,
        ),
      }),
    ).toThrow("Re-inventory pool factories: deployables/platform-worker/src/database-pools.ts: createSyntheticPool");
    const larger = previewPostgresDemand({
      readSource: withRuntimeValues((values) => {
        const entry = envEntry(values, "platform-worker", "DATABASE_POOL_MAX");
        entry.value = String(Number(entry.value) + 1);
      }),
    });
    const workerPools = baseline.inventory.filter(
      (row) => row.process === "platform-worker" && row.reason === "context + control pools",
    );
    expect(larger.demand).toBe(baseline.demand + workerPools.length);
    const aliased = previewPostgresDemand({
      readSource: withRuntimeValues((values) => {
        expect(envEntry(values, "platform-api", "DATABASE_URL_ORDERING_WAITER")).toBeUndefined();
        values.components["platform-api"].env.push({ name: "DATABASE_URL_ORDERING_WAITER", secret: true });
      }),
    });
    expect(aliased.demand).toBe(baseline.demand);
    expect(aliased.inventory).toHaveLength(baseline.inventory.length);
  });

  it("counts relay listeners only when the worker renders the relay enabled with listener URLs", () => {
    const baseline = previewPostgresDemand();
    const values = JSON.parse(readSource(runtimeValuesPath));
    expect(envEntry(values, "platform-worker", "WORKER_PROJECTION_WAKE_RELAY_ENABLED").value).toBe("false");
    const listeners = values.components["platform-worker"].env.filter((entry) =>
      entry.name.startsWith("WORKER_LISTENER_DATABASE_URL_"),
    );
    expect(listeners.length).toBeGreaterThan(0);
    const enable = (dropListeners) =>
      withRuntimeValues((candidate) => {
        envEntry(candidate, "platform-worker", "WORKER_PROJECTION_WAKE_RELAY_ENABLED").value = "true";
        if (dropListeners) {
          candidate.components["platform-worker"].env = candidate.components["platform-worker"].env.filter(
            (entry) => !entry.name.startsWith("WORKER_LISTENER_DATABASE_URL_"),
          );
        }
      });
    const enabled = previewPostgresDemand({ readSource: enable(false) });
    expect(enabled.inventory.filter((row) => row.reason === "projection wake relay listener")).toHaveLength(
      listeners.length,
    );
    expect(enabled.demand).toBe(baseline.demand + listeners.length);
    expect(previewPostgresDemand({ readSource: enable(true) }).demand).toBe(baseline.demand);
  });

  it("refuses a database component rendered with more than one pod", () => {
    expect(() =>
      previewPostgresDemand({
        readSource: withRuntimeValues((values) => {
          values.components["platform-api"].replicas = 2;
        }),
      }),
    ).toThrow("Re-inventory preview replicas: platform-api");
    expect(() =>
      previewPostgresDemand({
        readSource: withRuntimeValues((values) => {
          values.components["platform-worker"].autoscaling.enabled = true;
        }),
      }),
    ).toThrow("Re-inventory preview replicas: platform-worker");
    const baseline = previewPostgresDemand();
    const scaledWeb = previewPostgresDemand({
      readSource: withRuntimeValues((values) => {
        values.components["synthetic-web"] = syntheticWeb({ replicas: 2 });
      }),
    });
    expect(scaledWeb.demand).toBe(baseline.demand);
  });

  it("refuses demand inputs it cannot account for", () => {
    expect(() =>
      previewPostgresDemand({
        readSource: withSource(".github/workflows/platform-pr.yml", (source) =>
          source.replace(
            '--runtime-env "DEPLOYMENT_ENVIRONMENT=preview"',
            '--runtime-env "DEPLOYMENT_ENVIRONMENT=preview" --runtime-env "DATABASE_POOL_MAX=2"',
          ),
        ),
      }),
    ).toThrow(
      "Preview deploy overrides a connection demand input: .github/workflows/platform-pr.yml: DATABASE_POOL_MAX",
    );
    expect(() =>
      previewPostgresDemand({
        readSource: withSource(".github/workflows/platform-pr.yml", (source) =>
          source.replace(
            'add_optional_runtime_env "SES_AWS_REGION"',
            'add_optional_runtime_env "DATABASE_POOL_MAX" "2"\n          add_optional_runtime_env "SES_AWS_REGION"',
          ),
        ),
      }),
    ).toThrow(
      "Preview deploy overrides a connection demand input: .github/workflows/platform-pr.yml: DATABASE_POOL_MAX",
    );
    expect(() =>
      previewPostgresDemand({
        readSource: withSource(".github/workflows/platform-ephemeral-verification.yml", (source) =>
          source.replace(
            '--runtime-env "DEPLOYMENT_ENVIRONMENT=preview"',
            '--runtime-env "DEPLOYMENT_ENVIRONMENT=preview" --runtime-env WORKER_PROJECTION_WAKE_RELAY_ENABLED=true',
          ),
        ),
      }),
    ).toThrow(
      "Preview deploy overrides a connection demand input: .github/workflows/platform-ephemeral-verification.yml: WORKER_PROJECTION_WAKE_RELAY_ENABLED",
    );
    expect(() =>
      previewPostgresDemand({
        readSource: withSource(".github/workflows/platform-ephemeral-verification.yml", (source) =>
          source.replace(
            "run: pnpm run smoke:platform",
            "run: kubectl exec pod -- pnpm --filter @chase-sets/app-platform-api run bootstrap:production\n      - run: pnpm run smoke:platform",
          ),
        ),
      }),
    ).toThrow("Unaccounted in-pod preview command");
    expect(() =>
      previewPostgresDemand({
        readSource: withRuntimeValues((values) => {
          values.components["synthetic-web"] = syntheticWeb();
          values.components["synthetic-web"].env.push({ name: "DATABASE_URL_CATALOG", secret: true });
        }),
      }),
    ).toThrow("Unaccounted preview database consumer: synthetic-web");
    expect(() =>
      previewPostgresDemand({
        readSource: withSource(
          "infrastructure/platform-runtime/health.ts",
          (source) => `${source}\nconst synthetic = new Pool({ max: 1 });\n`,
        ),
      }),
    ).toThrow("Unaccounted preview Postgres client constructor: infrastructure/platform-runtime/health.ts");
  });

  it("leaves the operator-only census out of preview demand only while no scanned source imports it", () => {
    const census = "deployables/platform-worker/src/native-group-census.ts";
    expect(readSource(census)).toMatch(/createPgPool/);
    expect(() => previewPostgresDemand({ readSource })).not.toThrow();
    expect(() =>
      previewPostgresDemand({
        readSource: withSource(
          "deployables/platform-worker/src/main.ts",
          (source) => `import { runCensus } from "./native-group-census.js";\n${source}`,
        ),
      }),
    ).toThrow(`Operator-only Postgres client source imported by deployables/platform-worker/src/main.ts: ${census}`);
    expect(() =>
      previewPostgresDemand({
        readSource: withSource(census, (source) => source.replaceAll("createPgPool(", "createPool(")),
      }),
    ).toThrow(`Missing operator-only Postgres client source: ${census}`);
  });
});
