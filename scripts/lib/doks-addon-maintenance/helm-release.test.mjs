import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, unlink, rmdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import process from "node:process";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { parse } from "yaml";
import { pinned, planClusterAddons } from "../../doks-cluster-addons.mjs";
import { createDoksLocalChartReader, helmChartDigest } from "./chart-content.mjs";
import { decodeDoksValuesRender, planDoksValuesRender, readDoksHelmUpgrade } from "./expected-values.mjs";
import { verifyDoksHelmRelease } from "./helm-release.mjs";

const { test } = process.env.VITEST ? await import("vitest") : await import("node:test");

const context = "do-nyc1-chase-sets-staging";
const deployedAt = "2026-12-02T18:00:00Z";
const syntheticChart = {
  metadata: { name: "argo-rollouts", version: "2.41.0", appVersion: "v1.9.0" },
  templates: [{ name: "templates/synthetic-notes.txt", data: "YQ==" }],
};
const expectation = {
  release: "argo-rollouts",
  namespace: "argo-rollouts",
  chart: "argo-rollouts",
  version: "2.41.0",
  appVersion: "v1.9.0",
  values: { controller: { replicas: 2, extraArgs: ["a", "b"] }, dashboard: { enabled: false } },
  chartDigest: helmChartDigest(syntheticChart),
};
const metadata = {
  name: expectation.release,
  namespace: expectation.namespace,
  chart: expectation.chart,
  version: expectation.version,
  appVersion: expectation.appVersion,
  status: "deployed",
  revision: 42,
  deployedAt,
};
const latest = {
  chart: "argo-rollouts-2.41.0",
  app_version: "v1.9.0",
  status: "deployed",
  revision: 42,
  updated: "2026-12-02T18:00:00.123456Z",
  description: "unchanged",
};

function recorder(replies, overrides = {}) {
  const calls = [];
  const verify = verifyDoksHelmRelease({
    kubeContext: context,
    expected: expectation,
    async readHelm(args) {
      const next = replies[calls.length];
      calls.push(args);
      if (next instanceof Error) throw next;
      return typeof next === "string" ? next : JSON.stringify(next);
    },
    async readSecret(name, namespace) {
      assert.equal(name, "sh.helm.release.v1.argo-rollouts.v42");
      assert.equal(namespace, "argo-rollouts");
      return JSON.stringify(helmStorageFixture(42, { ...expectation, chartContent: syntheticChart }));
    },
    ...overrides,
  });
  return { calls, verify };
}

test("binds all Helm reads and the stored payload to the exact installed revision", async () => {
  const { calls, verify } = recorder([metadata, expectation.values, [latest]]);
  assert.deepEqual(await verify, { status: "verified", revision: 42, deployedAt });
  const scope = ["--namespace", "argo-rollouts", `--kube-context=${context}`, "--output", "json"];
  assert.deepEqual(calls, [
    ["get", "metadata", "argo-rollouts", ...scope],
    ["get", "values", "argo-rollouts", "--revision", "42", ...scope],
    ["history", "argo-rollouts", "--max", "1", ...scope],
  ]);
});

test("refuses incomplete pins or missing context before any read", async () => {
  for (const overrides of [{ kubeContext: "" }, { expected: { ...expectation, appVersion: undefined } }]) {
    const { calls, verify } = recorder([], overrides);
    assert.deepEqual(await verify, { status: "unknown", reason: "invalid-expectation" });
    assert.deepEqual(calls, []);
  }
});

test("metadata identity is pinned, not merely well-shaped", async () => {
  for (const change of [
    { name: "other" },
    { namespace: "default" },
    { chart: "other" },
    { version: "0.0.0" },
    { appVersion: "v0.0.0" },
    { status: "pending-upgrade" },
  ]) {
    const { calls, verify } = recorder([{ ...metadata, ...change }]);
    assert.deepEqual(await verify, { status: "drift", reason: "metadata-mismatch" });
    assert.equal(calls.length, 1);
  }
});

test("values must be complete even when release description is unchanged", async () => {
  for (const observed of [
    {},
    { ...expectation.values, controller: { replicas: 9, extraArgs: ["a", "b"] } },
    { ...expectation.values, controller: { replicas: 2, extraArgs: ["b", "a"] } },
    { ...expectation.values, extra: true },
  ]) {
    const { calls, verify } = recorder([metadata, observed, [latest]]);
    assert.deepEqual(await verify, { status: "drift", reason: "values-mismatch" });
    assert.equal(calls.length, 2);
  }
});

test("same-revision history must independently match the pinned chart and app version", async () => {
  for (const change of [{ chart: "argo-rollouts-0.0.0" }, { app_version: "v0.0.0" }, { status: "superseded" }]) {
    const { verify } = recorder([metadata, expectation.values, [{ ...latest, ...change }]]);
    assert.deepEqual(await verify, { status: "drift", reason: "history-mismatch" });
  }
});

test("a newer history revision cannot verify values read from an older deployment", async () => {
  const { verify } = recorder([metadata, expectation.values, [{ ...latest, revision: 43 }]]);
  assert.deepEqual(await verify, { status: "unknown", reason: "revision-changed" });
});

test("same-revision history must come from the same deployment, not a replacement", async () => {
  const { verify } = recorder([metadata, expectation.values, [{ ...latest, updated: "2026-12-02T18:00:01Z" }]]);
  assert.deepEqual(await verify, { status: "unknown", reason: "deployment-time-changed" });
});

test("failed or malformed reads return a bounded reason and no provider output", async () => {
  for (const [replies, reason] of [
    [[new Error("do-not-echo-provider-stderr")], "metadata-unavailable"],
    [['{"status":'], "metadata-unavailable"],
    [[{ ...metadata, revision: Number.MAX_SAFE_INTEGER + 1 }], "metadata-unavailable"],
    [[{ ...metadata, deployedAt: undefined }], "metadata-unavailable"],
    [[metadata, null], "values-unavailable"],
    [[metadata, expectation.values, []], "history-unavailable"],
    [[metadata, expectation.values, [latest, latest]], "history-unavailable"],
    [[metadata, expectation.values, [{ ...latest, updated: "invalid" }]], "history-unavailable"],
  ]) {
    const { verify } = recorder(replies);
    assert.deepEqual(await verify, { status: "unknown", reason });
  }
  for (const readSecret of [
    () => {
      throw new Error("do-not-echo-secret");
    },
    () => JSON.stringify({ data: { release: "do-not-echo-secret" } }),
    () => JSON.stringify(helmStorageFixture(43)),
  ]) {
    const { verify } = recorder([metadata, expectation.values, [latest]], { readSecret });
    assert.deepEqual(await verify, { status: "unknown", reason: "stored-release-unavailable" });
  }
});

function helmStorageFixture(revision, expected = expectation) {
  const { release, namespace, chart, version, appVersion, values } = expected;
  const encoded = gzipSync(
    JSON.stringify({
      name: release,
      namespace,
      version: revision,
      info: { last_deployed: latest.updated, status: "deployed", description: latest.description },
      chart: {
        ...(expected.chartContent ?? {}),
        metadata: { ...expected.chartContent?.metadata, name: chart, version, appVersion },
      },
      config: values,
    }),
  ).toString("base64");
  return {
    apiVersion: "v1",
    kind: "Secret",
    type: "helm.sh/release.v1",
    metadata: {
      name: `sh.helm.release.v1.${release}.v${revision}`,
      namespace,
      labels: { name: release, owner: "helm", status: "deployed", version: String(revision) },
    },
    data: { release: Buffer.from(encoded).toString("base64") },
  };
}

const helmBinary = process.env.DOKS_TEST_OFFLINE_HELM;
if (helmBinary !== undefined) {
  test("real Helm 4 serializes protected maintenance reads without fetches or writes", async () => {
    assert(isAbsolute(helmBinary));
    const storage = new Map();
    const reads = [];
    const refused = [];
    let readType;
    const server = createServer((request, response) => {
      const { pathname, searchParams } = new URL(request.url, "http://127.0.0.1");
      function send(body, code = 200) {
        response.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(body));
      }
      reads.push([readType, request.method, pathname]);
      if (request.method === "GET") {
        if (pathname === "/version") return send({ major: "1", minor: "32", gitVersion: "v1.32.0" });
        for (const { metadata, values, history, payload } of storage.values()) {
          const { namespace, labels: released } = metadata.metadata;
          const api = `/api/v1/namespaces/${namespace}/secrets`;
          if (pathname === `${api}/${values.metadata.name}` && readType === "values") return send(values);
          if (pathname === `${api}/${payload.metadata.name}` && readType === "storage") return send(payload);
          const labels = new Set((searchParams.get("labelSelector") ?? "").split(","));
          if (
            pathname === api &&
            ["metadata", "history"].includes(readType) &&
            labels.has(`name=${released.name}`) &&
            labels.has("owner=helm")
          ) {
            return send({
              apiVersion: "v1",
              kind: "SecretList",
              items: [readType === "history" ? history : metadata],
            });
          }
        }
      }
      refused.push([request.method, pathname]);
      return send({ apiVersion: "v1", kind: "Status", status: "Failure", reason: "Forbidden", code: 403 }, 403);
    });
    const home = await mkdtemp(join(tmpdir(), "doks-helm-wire-"));
    const config = join(home, "config.json");
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      await writeFile(
        config,
        JSON.stringify({
          apiVersion: "v1",
          kind: "Config",
          clusters: [{ name: "fixture", cluster: { server: `http://127.0.0.1:${server.address().port}` } }],
          contexts: ["staging", "production"].map((name) => ({
            name,
            context: { cluster: "fixture", user: "fixture" },
          })),
          users: [{ name: "fixture", user: {} }],
        }),
      );
      const exec = promisify(execFile);
      const commands = [];
      const localCharts = new Map();
      async function helm(type, args, limits) {
        readType = type;
        commands.push(type);
        return (
          await exec(helmBinary, args, {
            env: {
              SystemRoot: process.env.SystemRoot ?? "",
              KUBECONFIG: config,
              HELM_DRIVER: "secret",
              HELM_CACHE_HOME: home,
              HELM_CONFIG_HOME: home,
              HELM_DATA_HOME: home,
              HELM_PLUGINS: join(home, "no-plugins"),
              HTTP_PROXY: "http://127.0.0.1:0",
              HTTPS_PROXY: "http://127.0.0.1:0",
              NO_PROXY: "127.0.0.1",
            },
            timeout: 5000,
            maxBuffer: limits?.maxBuffer ?? 64 * 1024,
            windowsHide: true,
          })
        ).stdout;
      }
      assert.match(await helm("version", ["version", "--short"]), /^v4\./u);
      const readHelm = (args) => {
        assert(args[0] === "history" || (args[0] === "get" && ["values", "metadata"].includes(args[1])));
        return helm(args[0] === "history" ? "history" : args[1], args);
      };
      const readSecret = async (name, namespace) => {
        readType = "storage";
        const response = await fetch(
          `http://127.0.0.1:${server.address().port}/api/v1/namespaces/${namespace}/secrets/${name}`,
        );
        assert.equal(response.status, 200);
        return response.text();
      };
      const readLocalChart = createDoksLocalChartReader({
        async renderHelm(args, limits) {
          assert(args.includes("--dry-run=client") && !args.includes("--dependency-update"));
          const output = await helm("local-chart", args, limits);
          localCharts.set(args[1], JSON.parse(output).chart);
          return output;
        },
      });
      const chartLimits = { maxBuffer: 8 * 1024 * 1024 };
      const issuer = pinned.clusterIssuers;
      const issuerMetadata = parse(readFileSync(join(issuer.chartPath, "Chart.yaml"), "utf8"));
      const localIssuer = { ...issuer, version: issuerMetadata.version, appVersion: issuerMetadata.appVersion };
      function setRelease(expected, overrides = {}) {
        const fixture = helmStorageFixture(42, expected);
        storage.set(expected.release, {
          metadata: fixture,
          values: fixture,
          history: fixture,
          payload: fixture,
          ...overrides,
        });
      }
      await assert.rejects(
        readLocalChart(
          {
            reference: pinned.ingressNginx.chartPath,
            archiveSha256: "f".repeat(64),
            release: "ingress-nginx",
            namespace: "ingress-nginx",
          },
          chartLimits,
        ),
      );
      await assert.rejects(
        readLocalChart(
          {
            reference: pinned.certManager.chart,
            archiveSha256: "f".repeat(64),
            release: "cert-manager",
            namespace: "cert-manager",
          },
          chartLimits,
        ),
      );
      assert(!commands.includes("local-chart"), "missing and unpinned archives must not invoke Helm");
      for (const environment of ["staging", "production"]) {
        const commands = planClusterAddons({ environment })
          .map(({ command }) => command)
          .filter(([tool, verb]) => tool === "helm" && verb === "upgrade");
        for (const { releaseName: release, namespace, version, appVersion, chartPath, sha256 } of [
          pinned.ingressNginx,
          localIssuer,
          ...(environment === "production" ? [pinned.argoRollouts] : []),
        ]) {
          const command = commands.find((args) => readDoksHelmUpgrade(args).release === release);
          const material =
            environment === "staging" && release === "ingress-nginx"
              ? [
                  ...command,
                  "--set-string",
                  "controller.annotations.chasesets\\.com/ingress-apply-id=staging-ingress-1-1",
                ]
              : command;
          const values = decodeDoksValuesRender(
            await helm("template", planDoksValuesRender(material, pinned.clusterIssuers.chartPath)),
          );
          if (release === "ingress-nginx") {
            assert.equal(
              values.controller.service.annotations["service.beta.kubernetes.io/do-loadbalancer-name"],
              `chase-sets-${environment}-doks-ingress`,
            );
            assert.equal(
              values.controller.annotations?.["chasesets.com/ingress-apply-id"],
              environment === "staging" ? "staging-ingress-1-1" : undefined,
            );
          }
          const chartDigest = await readLocalChart(
            { reference: chartPath, archiveSha256: sha256, release, namespace },
            chartLimits,
          );
          const entry = {
            release,
            namespace,
            chart: release,
            version,
            appVersion,
            values,
            chartDigest,
            chartContent: localCharts.get(release),
          };
          setRelease(entry);
          assert.deepEqual(
            await verifyDoksHelmRelease({ kubeContext: environment, expected: entry, readHelm, readSecret }),
            {
              status: "verified",
              revision: 42,
              deployedAt,
            },
          );
          const verify = () =>
            verifyDoksHelmRelease({ kubeContext: environment, expected: entry, readHelm, readSecret });
          setRelease({
            ...entry,
            chartContent: {
              ...entry.chartContent,
              templates: [{ name: "templates/synthetic-substitute.yaml", data: "c3Vic3RpdHV0ZQ==" }],
            },
          });
          assert.deepEqual(await verify(), { status: "drift", reason: "stored-chart-mismatch" });
          for (const [type, change, reason] of [
            ["metadata", { appVersion: "v0.0.0" }, "metadata-mismatch"],
            ["history", { chart: "foreign-chart" }, "history-mismatch"],
            ["history", { appVersion: "v0.0.0" }, "history-mismatch"],
            ["values", { values: { ...entry.values, unexpectedAdditionalValue: true } }, "values-mismatch"],
            ["payload", { values: { ...entry.values, unexpectedAdditionalValue: true } }, "stored-values-mismatch"],
          ]) {
            setRelease(entry, { [type]: helmStorageFixture(42, { ...entry, ...change }) });
            assert.deepEqual(await verify(), { status: "drift", reason }, `${environment} ${entry.release} ${type}`);
          }
          setRelease(entry, { history: helmStorageFixture(43, entry) });
          assert.deepEqual(await verify(), { status: "unknown", reason: "revision-changed" });
        }
      }
      assert.deepEqual(refused, []);
      assert(
        !reads.some(([type]) => ["template", "local-chart"].includes(type)),
        "local rendering contacted the cluster",
      );
      assert.equal(commands.filter((type) => type === "template").length, 5);
      assert.equal(commands.filter((type) => type === "local-chart").length, 5);
      assert(reads.every(([, method]) => method === "GET"));
    } finally {
      if (server.listening) await new Promise((resolve) => server.close(resolve));
      await unlink(config).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
      await rmdir(home);
    }
  });
}
