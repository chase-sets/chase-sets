import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, expect, test } from "vitest";
import { parse } from "yaml";
import { pinned, planClusterAddons } from "./doks-cluster-addons.mjs";
import { runProductionAddonMaintenance } from "./doks-production-addon-maintenance.mjs";
import { createDoksLocalChartReader } from "./lib/doks-addon-maintenance/chart-content.mjs";
import {
  syntheticObject,
  syntheticProductionArgoDeployment,
} from "./lib/doks-addon-maintenance/direct-health.test-support.mjs";
import { decodeDoksValuesRender } from "./lib/doks-addon-maintenance/expected-values.mjs";
import {
  planProductionMaintenance,
  productionCertManager,
  productionKeda,
  sha256,
} from "./lib/doks-addon-maintenance/production-plan.mjs";

const repo = "chase-sets/chase-sets";
const file = ".github/workflows/platform-production-cluster-addons.yml";
const workflow = parse(readFileSync(new URL(`../${file}`, import.meta.url), "utf8"));
const source = "a".repeat(40);
const clusterUID = "f0000000-0000-0000-0000-000000000001";
const objectUID = "f0000000-0000-0000-0000-000000000002";
const kubeContext = "synthetic-production";
const dnsToken = "synthetic-dns-token-never-logged";
const time = "2026-01-01T00:00:00Z";
const kedaBytes = Buffer.from("# Synthetic KEDA bytes; no upstream fetch\n");
const keda = { ...productionKeda, sha256: sha256(kedaBytes) };
const temp = [];
const appVersions = ["1.15.1", "v1.16.2", "v1.9.0", "0.1.0"];

afterEach(() => {
  for (const directory of temp.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function dispatch() {
  return {
    GITHUB_ACTIONS: "true",
    GITHUB_REPOSITORY: repo,
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REF: "refs/heads/main",
    GITHUB_WORKFLOW_REF: `${repo}/${file}@refs/heads/main`,
    GITHUB_WORKFLOW_SHA: source,
    GITHUB_SHA: source,
    GITHUB_RUN_ATTEMPT: "1",
    GITHUB_RUN_ID: "101",
    RELEASE_REF: source,
    PREFLIGHT_ONLY: "true",
    EXPECTED_PLAN: "",
    CONFIRM: "preflight production cluster addons",
  };
}

function control({ enabled = false } = {}) {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), "synthetic-production-addon-")));
  temp.push(directory);
  const kubeconfig = path.join(directory, "doks-production-maintenance.kubeconfig");
  writeFileSync(kubeconfig, "synthetic, never used as credentials", { mode: 0o400 });
  const env = {
    ...dispatch(),
    RUNNER_TEMP: directory,
    KUBECONFIG: kubeconfig,
    DOKS_CLUSTER_IDENTITY: clusterUID,
    DOKS_KUBE_CONTEXT: kubeContext,
    DOKS_ARGO_ROLLOUTS_ENABLED: String(enabled),
    GH_TOKEN: "synthetic-gh-token",
    HELM_DRIVER: "synthetic-wrong-driver",
    HELM_KUBEAPISERVER: "synthetic-wrong-server",
  };
  const plans = planProductionMaintenance();
  const rows = new Map(
    plans.map(({ release, namespace, version }, index) => {
      const appVersion = appVersions[index];
      const values = release === "ingress-nginx" ? { controller: { replicaCount: 1 } } : { fixture: release };
      const chart = {
        metadata: { name: release, version, appVersion },
        templates: [{ name: "templates/synthetic.yaml", data: "YQ==" }],
      };
      return [release, { release, namespace, version, appVersion, revision: 5, values, chart }];
    }),
  );
  const writes = [];
  const faults = {};
  const calls = [];
  const forbid = [];
  let allowWrites = false;
  const execute = async (tool, args, options) => {
    const respond = (output) => ({
      stdout: typeof output === "string" || Buffer.isBuffer(output) ? output : JSON.stringify(output),
    });
    calls.push([tool, ...args]);
    // Reject and record every command outside the synthetic allowlist.
    try {
      expect(options.env.KUBECONFIG).toBeUndefined();
      expect(options.env.HELM_KUBEAPISERVER).toBeUndefined();
      expect(options.env.HELM_DRIVER).toBe("secret");
      expect(options.env.DIGITALOCEAN_ACCESS_TOKEN).toBeUndefined();
      expect(options.env.GH_TOKEN).toBe(tool === "gh" ? env.GH_TOKEN : undefined);
      expect(JSON.stringify(args)).not.toContain(dnsToken);
      if (tool === "git") {
        if (args[0] === "rev-parse") return respond(faults.checkout ?? source);
        if (args[0] === "status") return respond(faults.dirty ?? "");
      }
      if (tool === "gh" && args[1] === `repos/${repo}/git/ref/heads/main`) {
        return respond(faults.main ?? source);
      }
      if (tool === "curl") {
        expect(args.at(-1)).toBe(productionKeda.url);
        expect(options.encoding).toBe("buffer");
        return respond(faults.kedaBytes ?? kedaBytes);
      }
      if (tool === "helm" && args[0] === "version") return respond(faults.helmVersion ?? "v4.2.3");
      if (tool === "helm" && args[0] === "template") {
        expect(args.some((arg) => arg.startsWith("--kube"))).toBe(false);
        const index = plans.findIndex((step) => JSON.stringify(step.renderArgs) === JSON.stringify(args));
        expect(index).toBeGreaterThanOrEqual(0);
        return respond(
          `---\n# Source: doks-values-probe/templates/values.tpl\n${JSON.stringify({
            apiVersion: "v1",
            kind: "ConfigMap",
            metadata: { name: "doks-values-probe" },
            data: { "values.json": JSON.stringify(rows.get(plans[index].release).values) },
          })}\n`,
        );
      }
      if (tool === "helm" && args[0] === "install" && args.includes("--dry-run=client")) {
        expect(allowWrites && writes.length >= 5).toBe(true);
        expect(args.some((arg) => arg.startsWith("--kube"))).toBe(false);
        expect(path.isAbsolute(args[2])).toBe(true);
        return respond({ chart: rows.get(args[1]).chart });
      }
      if (tool === "helm") {
        expect(args).toContain(`--kubeconfig=${kubeconfig}`);
        expect(args).toContain(`--kube-context=${kubeContext}`);
        if (args[0] === "get" && ["metadata", "values"].includes(args[1])) {
          const { release: name, namespace, version, appVersion, revision, values } = rows.get(args[2]);
          expect(args[args.indexOf("--namespace") + 1]).toBe(namespace);
          if (args[1] === "values") return respond(faults.valuesDrift ? { unexpected: true } : values);
          return respond({
            name,
            namespace,
            chart: name,
            version,
            appVersion,
            revision,
            status: "deployed",
            deployedAt: time,
          });
        }
        if (args[0] === "history") {
          const { release, revision, version, appVersion } = rows.get(args[1]);
          return respond([
            {
              revision,
              chart: `${release}-${version}`,
              app_version: faults.historyAppVersion ?? appVersion,
              updated: time,
              status: "deployed",
            },
          ]);
        }
        if (args[0] === "list")
          return respond([
            ...plans.map(({ release, namespace, version }) => ({
              name: release,
              namespace,
              chart: `${release}-${version}`,
            })),
            ...(faults.helmKeda ? [{ name: "synthetic-keda", namespace: "keda", chart: "keda-2.17.2" }] : []),
          ]);
        if (args[0] === "upgrade" && allowWrites) {
          const cmd = plans[writes.filter(([tool]) => tool === "helm").length];
          expect(args.slice(0, -2)).toEqual(cmd.args);
          writes.push([tool, ...args]);
          if (faults.helmFailure === cmd.release) return Promise.reject(new Error(dnsToken));
          if (!faults.revisionNotAdvanced) rows.get(cmd.release).revision += 1;
          return respond("");
        }
      }
      if (tool === "kubectl") {
        expect(args).toContain(`--kubeconfig=${kubeconfig}`);
        if (args[1] === "config") return respond(faults.context ?? kubeContext);
        expect(args).toContain(`--context=${kubeContext}`);
        const [, kind, name] = args;
        if (args[0] === "get") {
          if (kind === "namespace" && name === "kube-system")
            return respond({
              apiVersion: "v1",
              kind: "Namespace",
              metadata: { name, uid: faults.clusterUID ?? clusterUID },
              status: { phase: "Active" },
            });
          if (kind === "secret" && name === "digitalocean-dns-token") {
            expect(args.some((arg) => arg.startsWith("--output=jsonpath=") && !arg.includes(".data"))).toBe(true);
            return respond(
              `v1|Secret|Opaque|digitalocean-dns-token|cert-manager|${objectUID}|${faults.secretVersion ?? "100"}|doks-cluster-addons|production-dns01|`,
            );
          }
          if (kind === "secret" && name.startsWith("sh.helm.release.v1.")) {
            const row = [...rows.values()].find(
              ({ release, revision }) => name === `sh.helm.release.v1.${release}.v${revision}`,
            );
            const stored = gzipSync(
              JSON.stringify({
                name: row.release,
                namespace: row.namespace,
                version: row.revision,
                info: { status: "deployed" },
                chart: row.chart,
                config: row.values,
              }),
            ).toString("base64");
            return respond({
              apiVersion: "v1",
              kind: "Secret",
              type: "helm.sh/release.v1",
              metadata: {
                name,
                namespace: row.namespace,
                labels: { owner: "helm", name: row.release, version: String(row.revision), status: "deployed" },
              },
              data: { release: Buffer.from(stored).toString("base64") },
            });
          }
          if (
            name.startsWith("keda-") ||
            name.endsWith(".keda.sh") ||
            name.endsWith(".eventing.keda.sh") ||
            name === "v1beta1.external.metrics.k8s.io"
          ) {
            const object = syntheticObject(kind, name);
            if (faults.directOwner && name === "keda-operator")
              object.metadata.ownerReferences = [{ controller: true }];
            return respond(object);
          }
          const issuer = kind === "clusterissuer.cert-manager.io";
          let object;
          if (issuer) {
            expect(name).toMatch(/^letsencrypt-(?:production|staging)$/u);
            object = {
              apiVersion: "cert-manager.io/v1",
              kind: "ClusterIssuer",
              metadata: {
                name,
                labels: { "app.kubernetes.io/managed-by": "Helm" },
                annotations: {
                  "meta.helm.sh/release-name": "chase-sets-doks-ingress",
                  "meta.helm.sh/release-namespace": "cert-manager",
                },
              },
            };
          } else if (name === "ingress-nginx-controller") {
            object = syntheticProductionArgoDeployment();
            object.metadata = {
              ...object.metadata,
              name,
              namespace: "ingress-nginx",
              annotations: {
                "meta.helm.sh/release-name": "ingress-nginx",
                "meta.helm.sh/release-namespace": "ingress-nginx",
              },
            };
            object.spec = {
              replicas: 1,
              template: { spec: { containers: [{ name: "controller", image: pinned.ingressNginx.controllerImage }] } },
            };
            for (const field of ["replicas", "updatedReplicas", "readyReplicas", "availableReplicas"])
              object.status[field] = 1;
          } else {
            object = name === "argo-rollouts" ? syntheticProductionArgoDeployment() : syntheticObject(kind, name);
          }
          if (faults.helmOwner && name === "argo-rollouts") object.metadata.annotations = {};
          object.metadata.uid = objectUID;
          return respond(object);
        }
        if (allowWrites && args[0] === "patch") {
          expect(args.slice(1, 7)).toEqual([
            "secret",
            "digitalocean-dns-token",
            "--namespace",
            "cert-manager",
            "--type=json",
            "--patch-file=/dev/stdin",
          ]);
          expect(JSON.parse(options.input)).toEqual([
            { op: "test", path: "/metadata/uid", value: objectUID },
            { op: "test", path: "/metadata/resourceVersion", value: "100" },
            { op: "replace", path: "/data/access-token", value: Buffer.from(dnsToken).toString("base64") },
          ]);
          writes.push([tool, ...args]);
          return respond(dnsToken); // Tool responses never become evidence.
        }
        if (allowWrites && args[0] === "apply") {
          expect(args.slice(0, 4)).toEqual(["apply", "--server-side", "--request-timeout=60s", "-f"]);
          expect(readFileSync(args[4])).toEqual(kedaBytes);
          writes.push([tool, ...args]);
          return respond("");
        }
        if (allowWrites && ["wait", "rollout"].includes(args[0])) return respond("");
      }
      throw new Error("Synthetic runner rejected an unexpected command");
    } catch (error) {
      forbid.push(error);
      throw error;
    }
  };
  const run = (overrides) => runProductionAddonMaintenance({ env: { ...env, ...overrides }, execute, keda });
  return {
    calls,
    writes,
    faults,
    forbid,
    directory,
    run,
    async apply(preflight, overrides, { recordWrites = true } = {}) {
      allowWrites = recordWrites;
      return run({
        PREFLIGHT_ONLY: "false",
        CONFIRM: "apply production cluster addons",
        EXPECTED_PLAN: preflight.planSHA256,
        PRODUCTION_RELEASE_LOCKED: "false",
        DIGITALOCEAN_ACCESS_TOKEN: dnsToken,
        ...overrides,
      });
    },
  };
}

test("the workflow's only protected job uses existing production authority and gates capture on apply success", () => {
  const deploy = parse(readFileSync(new URL("../.github/workflows/platform-production.yml", import.meta.url), "utf8"));
  expect(Object.keys(workflow.on)).toEqual(["workflow_dispatch"]);
  expect(workflow.on.workflow_dispatch.inputs.preflight_only.default).toBe(true);
  expect(workflow.permissions).toEqual({ contents: "read" });
  expect(workflow.concurrency).toEqual({ group: "platform-registry-mutation", "cancel-in-progress": false });
  expect(deploy.concurrency.group).toContain(workflow.concurrency.group);
  expect(Object.keys(workflow.jobs)).toEqual(["admit", "maintain"]);
  expect(workflow.jobs.admit.environment).toBeUndefined();
  expect(workflow.jobs.maintain).toMatchObject({ needs: "admit", environment: "production" });
  const steps = workflow.jobs.maintain.steps;
  const grants = parse(
    readFileSync(
      new URL("../.github/authority/platform-production-cluster-addons/maintain.json", import.meta.url),
      "utf8",
    ),
  ).grants;
  const actual = steps.flatMap((step, index) =>
    Object.values(step.env ?? {}).flatMap((expression) =>
      [...expression.matchAll(/secrets\.([A-Z_]+)/gu)].map((match) => [`name:${step.name}#${index}`, match[1]]),
    ),
  );
  expect(
    grants
      .map(({ file: owner, jobId, stepAnchor, secretName }) => {
        expect([owner, jobId]).toEqual([file, "maintain"]);
        return [stepAnchor, secretName];
      })
      .sort(),
  ).toEqual(actual.sort());
  expect(steps[6].run).toContain("-backend-config=key=doks/production.tfstate");
  expect(steps[7].env.DIGITALOCEAN_ACCESS_TOKEN).toContain("!inputs.preflight_only");
  expect(steps[8]).toMatchObject({ if: "inputs.preflight_only == false", with: { "if-no-files-found": "error" } });
  expect(
    steps
      .map(({ run }) => run)
      .filter(Boolean)
      .join("\n"),
  ).not.toMatch(/docker|registry login|terraform apply|platform-kubernetes-deployment/iu);
});

test("actual unprivileged admission refuses dispatches other than exact confirmed first attempts on main", () => {
  const gitBash = "C:/Program Files/Git/bin/bash.exe";
  const bash = process.platform === "win32" && existsSync(gitBash) ? gitBash : "bash";
  const run = (overrides) =>
    spawnSync(bash, ["--noprofile", "--norc", "-c", workflow.jobs.admit.steps[0].run], {
      env: { ...process.env, ...dispatch(), ...overrides },
      encoding: "utf8",
    });
  expect(run({}).status).toBe(0);
  expect(
    run({ PREFLIGHT_ONLY: "false", CONFIRM: "apply production cluster addons", EXPECTED_PLAN: "3".repeat(64) }).status,
  ).toBe(0);
  for (const overrides of [
    { CONFIRM: "apply production cluster addons" },
    { RELEASE_REF: "b".repeat(40) },
    { GITHUB_WORKFLOW_SHA: "b".repeat(40) },
    { GITHUB_RUN_ATTEMPT: "2" },
    { GITHUB_REF: "refs/heads/feature" },
    { GITHUB_EVENT_NAME: "push" },
    { PREFLIGHT_ONLY: "false", CONFIRM: "apply production cluster addons" },
  ])
    expect(run(overrides).status, JSON.stringify(overrides)).toBe(1);
});

test.each([false, true])(
  "write-rejecting preflight and recorded production apply (rollouts enabled: %s)",
  async (enabled) => {
    const f = control({ enabled });
    const preflight = await f.run();
    expect(preflight).toMatchObject({
      status: "preflight",
      source,
      clusterUID,
      argoRolloutsEnabled: enabled,
      planSHA256: expect.stringMatching(/^[0-9a-f]{64}$/u),
      releases: expect.arrayContaining([expect.objectContaining({ release: "argo-rollouts", revision: 5 })]),
    });
    expect(f.writes).toEqual([]);
    expect(f.forbid).toEqual([]);
    expect(preflight.receipt).toBeUndefined();
    const applied = await f.apply(preflight);
    expect(f.forbid).toEqual([]);
    expect(applied).toEqual({
      status: "candidate",
      receipt: {
        schema: "doks-production-addon-capture/v1",
        environment: "production",
        source: { commit: source, runId: "101", attempt: "1" },
        clusterUID,
        argoRolloutsEnabled: enabled,
        planSHA256: preflight.planSHA256,
        helmDeployments: preflight.releases.map(({ release, namespace }) => ({
          release,
          namespace,
          revision: 6,
          deployedAt: new Date(time).toISOString(),
        })),
      },
    });
    expect(
      f.writes.map(([tool, verb, kind, name]) => [
        tool,
        verb,
        kind,
        tool === "kubectl" && verb === "patch" ? name : undefined,
      ]),
    ).toEqual([
      ["helm", "upgrade", "ingress-nginx", undefined],
      ["helm", "upgrade", "cert-manager", undefined],
      ["kubectl", "patch", "secret", "digitalocean-dns-token"],
      ["helm", "upgrade", "argo-rollouts", undefined],
      ["helm", "upgrade", "chase-sets-doks-ingress", undefined],
      ...(enabled ? [["kubectl", "apply", "--server-side", undefined]] : []),
    ]);
    expect(f.calls.some(([tool]) => tool === "curl")).toBe(enabled);
    expect(f.forbid).toEqual([]);
    expect(JSON.stringify({ applied, calls: f.calls })).not.toContain(dnsToken);
    expect(JSON.stringify({ applied, calls: f.calls })).not.toContain(Buffer.from(dnsToken).toString("base64"));
    expect(readdirSync(f.directory)).toEqual(["doks-production-maintenance.kubeconfig"]);
  },
);

test.each([
  ["confirmation", { CONFIRM: "apply production cluster addons" }, {}, "production-dispatch-refused"],
  ["unreviewed SHA", { RELEASE_REF: "b".repeat(40) }, {}, "production-dispatch-refused"],
  ["missing UID", { DOKS_CLUSTER_IDENTITY: "" }, {}, "production-dispatch-refused"],
  ["implicit rollouts setting", { DOKS_ARGO_ROLLOUTS_ENABLED: "" }, {}, "production-dispatch-refused"],
  ["checkout", {}, { checkout: "b".repeat(40) }, "production-target-unverified"],
  ["main moved", {}, { main: "b".repeat(40) }, "production-target-unverified"],
  ["wrong context", {}, { context: "synthetic-staging" }, "production-target-unverified"],
  ["wrong UID", {}, { clusterUID: objectUID }, "production-target-unverified"],
  ["wrong Helm", {}, { helmVersion: "v3.19.4" }, "production-pinned-inputs-unverified"],
  ["history drift", {}, { historyAppVersion: "v0.1.0" }, "production-ownership-unverified"],
  ["direct Argo owner", {}, { helmOwner: true }, "production-ownership-unverified"],
  ["Helm KEDA release", {}, { helmKeda: true }, "production-ownership-unverified"],
  ["foreign KEDA owner", {}, { directOwner: true }, "production-ownership-unverified"],
  ["changed KEDA bytes", {}, { kedaBytes: Buffer.from("wrong bytes") }, "production-pinned-inputs-unverified"],
])("refuses %s without any writes", async (_label, overrides, faults, reason) => {
  const f = control({ enabled: true });
  Object.assign(f.faults, faults);
  expect(await f.run(overrides)).toEqual({ status: "refused", reason });
  expect(f.writes).toEqual([]);
  expect(f.forbid).toEqual([]);
  if (reason === "production-dispatch-refused") expect(f.calls).toEqual([]);
});

test("apply refuses an unreviewed plan, changed frontier, missing token, and a locked release before writing", async () => {
  const f = control();
  const preflight = await f.run();
  for (const [overrides, reason] of [
    [{ EXPECTED_PLAN: "b".repeat(64) }, "reviewed-production-plan-mismatch"],
    [{ DIGITALOCEAN_ACCESS_TOKEN: "" }, "production-apply-input-unavailable"],
    [{ PRODUCTION_RELEASE_LOCKED: "true" }, "production-dispatch-refused"],
  ])
    expect(await f.apply(preflight, overrides, { recordWrites: false })).toEqual({ status: "refused", reason });
  f.faults.secretVersion = "101";
  expect(await f.apply(preflight, {}, { recordWrites: false })).toEqual({
    status: "refused",
    reason: "reviewed-production-plan-mismatch",
  });
  expect(f.writes).toEqual([]);
  expect(f.forbid).toEqual([]);
});

test.each([
  [{ helmFailure: "cert-manager" }, "production-apply-failed", 2],
  [{ valuesDrift: true }, "production-readback-unverified", 5],
  [{ revisionNotAdvanced: true }, "production-readback-unverified", 5],
])("only a completed apply with exact readback emits a receipt (%j)", async (fault, reason, count) => {
  const f = control();
  const preflight = await f.run();
  Object.assign(f.faults, fault);
  expect(await f.apply(preflight)).toEqual({ status: "refused", reason });
  expect(f.writes).toHaveLength(count);
  expect(f.forbid).toEqual([]);
});

test("production uses the preserved cert-manager bytes and rejects a changed or staging plan", () => {
  const plan = planProductionMaintenance();
  expect(sha256(readFileSync(productionCertManager.path))).toBe(productionCertManager.sha256);
  expect(plan.find(({ release }) => release === "cert-manager").args[2]).toBe(productionCertManager.path);
  expect(
    plan.every(
      ({ args }) => path.isAbsolute(args[2]) && !args.includes("--install") && !args.includes("--create-namespace"),
    ),
  ).toBe(true);
  expect(() => planProductionMaintenance(planClusterAddons({ environment: "staging" }))).toThrow(/upgrade plan/u);
  const broken = planClusterAddons({ environment: "production" });
  broken.at(-1).command.push("--set", "previewWildcardCertificate.enabled=true");
  expect(() => planProductionMaintenance(broken)).toThrow(/upgrade plan/u);
});

const offlineHelm = process.env.DOKS_TEST_OFFLINE_HELM;
if (offlineHelm !== undefined) {
  test("Helm 4 loads all preserved production charts and renders production-only inputs offline", async () => {
    const { directory } = control();
    expect(path.isAbsolute(offlineHelm)).toBe(true);
    const renderHelm = (args, limits) =>
      execFileSync(offlineHelm, args, {
        encoding: "utf8",
        timeout: 10_000,
        maxBuffer: limits?.maxBuffer ?? 2 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          SystemRoot: process.env.SystemRoot ?? "",
          HOME: directory,
          HELM_CACHE_HOME: directory,
          HELM_CONFIG_HOME: directory,
          HELM_DATA_HOME: directory,
          HELM_NO_PLUGINS: "1",
          KUBECONFIG: path.join(directory, "absent"),
          HTTP_PROXY: "http://127.0.0.1:0",
          HTTPS_PROXY: "http://127.0.0.1:0",
        },
      });
    expect(renderHelm(["version", "--short"])).toMatch(/^v4\./u);
    const readChart = createDoksLocalChartReader({ renderHelm, certManagerArchive: productionCertManager.path });
    const plans = planProductionMaintenance();
    for (const [{ release, namespace, args, renderArgs }, archiveSha256] of plans.map((step, index) => [
      step,
      [pinned.ingressNginx.sha256, productionCertManager.sha256, pinned.argoRollouts.sha256, undefined][index],
    ])) {
      expect(
        await readChart(
          { reference: args[2], release, namespace, archiveSha256 },
          {
            maxBuffer: 8 * 1024 * 1024,
          },
        ),
      ).toMatch(/^[0-9a-f]{64}$/u);
      const values = decodeDoksValuesRender(renderHelm(renderArgs));
      if (release === "chase-sets-doks-ingress") {
        expect(values.clusterIssuers.production.dns01).toEqual({ enabled: true, dnsZones: ["chasesets.com"] });
        expect(values.previewWildcardCertificate).toBeUndefined();
      }
    }
  });
}
