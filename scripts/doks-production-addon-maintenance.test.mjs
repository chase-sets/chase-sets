import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, expect, test } from "vitest";
import { parse, parseAllDocuments, stringify } from "yaml";
import { pinned, planClusterAddons } from "./doks-cluster-addons.mjs";
import { runProductionAddonMaintenance } from "./doks-production-addon-maintenance.mjs";
import { createDoksLocalChartReader } from "./lib/doks-addon-maintenance/chart-content.mjs";
import {
  syntheticObject,
  syntheticProductionArgoDeployment,
} from "./lib/doks-addon-maintenance/direct-health.test-support.mjs";
import { decodeDoksValuesRender } from "./lib/doks-addon-maintenance/expected-values.mjs";
import {
  kedaIntentPatch,
  planDirectKedaObjects,
  planProductionMaintenance,
  productionCertManager,
  productionHelmBudget,
  productionKeda,
  productionTiming,
  sha256,
  valuesDigest,
} from "./lib/doks-addon-maintenance/production-plan.mjs";

const repo = "chase-sets/chase-sets";
const file = ".github/workflows/platform-production-cluster-addons.yml";
const workflow = parse(readFileSync(new URL(`../${file}`, import.meta.url), "utf8"));
const source = "a".repeat(40);
const clusterUID = "f0000000-0000-0000-0000-000000000001";
const objectUID = "f0000000-0000-0000-0000-000000000002";
const kubeContext = "synthetic-production";
const dnsToken = "synthetic-dns-token-never-logged";
const encodedToken = Buffer.from(dnsToken).toString("base64");
const time = "2026-01-01T00:00:00Z";
const epoch = Date.parse(time);
const replacementUID = "f0000000-0000-0000-0000-000000000003";
const kedaAccount = "synthetic-keda-service-account";
const intentAnnotation = "synthetic.example/owned";
const kedaLabel = { "app.kubernetes.io/part-of": "synthetic-keda" };
const missingHookDocument = "---\n# Source: synthetic/hooks/missing.yaml\n";
const syntheticHookDocument = (event = "pre-rollback", name = "job") =>
  `---\n# Source: synthetic/hooks/${name}.yaml\napiVersion: batch/v1\nkind: Job\nmetadata:\n  name: ${name}\n  annotations:\n    helm.sh/hook: ${event}\n`;
const syntheticKedaResources = [
  { apiVersion: "v1", kind: "Namespace", metadata: { name: "keda", labels: kedaLabel } },
  {
    apiVersion: "v1",
    kind: "ServiceAccount",
    metadata: {
      name: kedaAccount,
      namespace: "keda",
      labels: kedaLabel,
      annotations: { [intentAnnotation]: "intended" },
    },
  },
  {
    apiVersion: "apps/v1",
    kind: "Deployment",
    metadata: { name: "keda-operator", namespace: "keda", labels: kedaLabel },
  },
];
const kedaBytes = Buffer.from(syntheticKedaResources.map((object) => `---\n${stringify(object)}`).join(""));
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

function control({ enabled = false, rollbackHookEventCount = 1 } = {}) {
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
    DOKS_ADMITTED_AT: String(epoch / 1000 - 60),
    DOKS_KUBE_REQUESTED_AT: String(epoch / 1000 - 10),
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
  const renderedOverrides = new Map();
  const renderValues = (release) =>
    faults.renderOverride && release === "ingress-nginx"
      ? { controller: { replicaCount: 2 } }
      : (renderedOverrides.get(release) ?? rows.get(release).values);
  const calls = [];
  const forbid = [];
  const rollback = [];
  let elapsed = 0;
  let dnsReads = 0;
  let dnsKey = "c3ludGhldGljLW9sZC10b2tlbg==";
  const kedaObjects = new Map(
    syntheticKedaResources.map(({ apiVersion, kind, metadata }, index) => {
      const live = kind === "Deployment" ? syntheticObject("deployment.apps", metadata.name) : { apiVersion, kind };
      return [
        metadata.name,
        {
          ...live,
          metadata: {
            ...live.metadata,
            ...structuredClone(metadata),
            uid: `f0000000-0000-0000-0000-00000000000${4 + index}`,
            resourceVersion: "200",
            ...(kind === "ServiceAccount" && {
              annotations: { [intentAnnotation]: "old", "synthetic.example/foreign": "keep" },
            }),
          },
        },
      ];
    }),
  );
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
      expect(JSON.stringify(args)).not.toContain(encodedToken);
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
            data: { "values.json": JSON.stringify(renderValues(plans[index].release)) },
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
        if (args[0] === "get" && args[1] === "hooks") {
          const row = rows.get(args[2]);
          expect(args[args.indexOf("--namespace") + 1]).toBe(row.namespace);
          expect(args[args.indexOf("--revision") + 1]).toBe("5");
          expect(options.encoding).toBe("buffer");
          const truncate =
            faults.truncateRollbackHook === "initial" ||
            (faults.truncateRollbackHook === "after-ingress" && writes.length > 0);
          return respond(
            faults.rollbackHook === row.release
              ? (faults.rollbackHookOutput ??
                  Buffer.from(syntheticHookDocument(faults.rollbackHookEvent) + (truncate ? missingHookDocument : "")))
              : Buffer.alloc(0),
          );
        }
        if (args[0] === "get" && ["metadata", "values"].includes(args[1])) {
          const { release: name, namespace, version, appVersion, revision, values } = rows.get(args[2]);
          expect(args[args.indexOf("--namespace") + 1]).toBe(namespace);
          if (args[1] === "values") {
            if (faults.expireReadback) elapsed += productionTiming.readbackMs;
            return respond(faults.valuesDrift ? { unexpected: true } : values);
          }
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
          const budget = productionHelmBudget(cmd, faults.rollbackHook === cmd.release ? rollbackHookEventCount : 0);
          expect(options.discardOutput).toBe(true);
          expect(options.timeout).toBe(budget.processMs);
          writes.push([tool, ...args]);
          if (faults.exhaustAfter === cmd.release) elapsed += options.timeout - 1;
          if (faults.advanceArgo && cmd.release === "ingress-nginx") rows.get("argo-rollouts").revision += 1;
          if (faults.delayedRollback === cmd.release) {
            elapsed += budget.upgradeMs + budget.upgradeHooksMs;
            rollback.push("upgrade-failed");
            elapsed += budget.rollbackMs;
            expect(options.timeout).toBeGreaterThan(budget.upgradeMs + budget.upgradeHooksMs + budget.rollbackMs);
            rollback.push("native-rollback-finished");
            return Promise.reject(new Error(dnsToken));
          }
          if (faults.helmFailure === cmd.release) return Promise.reject(new Error(dnsToken));
          if (!faults.revisionNotAdvanced) rows.get(cmd.release).revision += 1;
          rows.get(cmd.release).values = renderValues(cmd.release);
          if (cmd.release === "ingress-nginx") {
            if (faults.driftArgoRenderAfterIngress) renderedOverrides.set("argo-rollouts", { fixture: "changed" });
            if (faults.driftRollbackHookAfterIngress) faults.rollbackHookEvent = "post-rollback";
          }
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
            const output = args.find((arg) => arg.startsWith("--output=jsonpath="));
            expect(output).toBeDefined();
            const keyRead = output.endsWith("{.data.access-token}");
            let returnedUID = objectUID;
            if (keyRead) {
              dnsReads += 1;
              if (faults.dnsRead === "uid" || (faults.dnsRead === "final-uid" && dnsReads === 2))
                returnedUID = replacementUID;
            }
            const returnedKey = faults.dnsRead === "missing" ? "" : faults.dnsRead === "stale" ? "c3RhbGU=" : dnsKey;
            return respond(
              `v1|Secret|Opaque|digitalocean-dns-token|cert-manager|${returnedUID}|${faults.secretVersion ?? "100"}|doks-cluster-addons|production-dns01|${keyRead ? `|${returnedKey}` : ""}`,
            );
          }
          if (kedaObjects.has(name) && (name !== "keda-operator" || kind === "deployment.apps")) {
            const object = structuredClone(kedaObjects.get(name));
            if (name === kedaAccount) {
              if (faults.kedaMissing) return Promise.reject(new Error("synthetic not found"));
              if (faults.kedaReplaced) object.metadata.uid = replacementUID;
              if (faults.kedaFinalUID && object.metadata.annotations[intentAnnotation] === "intended")
                object.metadata.uid = replacementUID;
              if (faults.kedaForeignOwner) object.metadata.ownerReferences = [{ controller: true }];
            }
            if (faults.directOwner && name === "keda-operator")
              object.metadata.ownerReferences = [{ controller: true }];
            return respond(object);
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
        if (allowWrites && args[0] === "patch" && kind === "secret") {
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
            { op: "replace", path: "/data/access-token", value: encodedToken },
          ]);
          dnsKey = encodedToken;
          writes.push([tool, ...args]);
          return respond(dnsToken); // Tool responses never become evidence.
        }
        if (allowWrites && args[0] === "patch" && name === kedaAccount) {
          expect(args.slice(1, 9)).toEqual([
            "serviceaccount",
            kedaAccount,
            "--namespace",
            "keda",
            "--type=json",
            "--patch-file=/dev/stdin",
            "--request-timeout=15s",
            "--output=name",
          ]);
          const object = kedaObjects.get(name);
          const operations = JSON.parse(options.input);
          expect(operations).toEqual([
            { op: "test", path: "/metadata/uid", value: object.metadata.uid },
            { op: "test", path: "/metadata/resourceVersion", value: object.metadata.resourceVersion },
            { op: "add", path: "/metadata/annotations/synthetic.example~1owned", value: "intended" },
          ]);
          if (faults.kedaPatchRace === "replacement") object.metadata.uid = replacementUID;
          if (faults.kedaPatchRace === "resourceVersion") object.metadata.resourceVersion = "201";
          // Model the server evaluating the JSON Patch tests against the persisted object.
          if ([object.metadata.uid, object.metadata.resourceVersion].some((part, i) => part !== operations[i].value))
            return Promise.reject(new Error("synthetic conflict"));
          object.metadata.annotations[intentAnnotation] = operations[2].value;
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
  const run = (overrides) =>
    runProductionAddonMaintenance({
      env: { ...env, ...overrides },
      execute,
      keda,
      clock: { wall: () => epoch + elapsed, monotonic: () => elapsed },
    });
  return {
    calls,
    writes,
    faults,
    forbid,
    rollback,
    kedaObjects,
    advance: (ms) => {
      elapsed += ms;
    },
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
  expect(workflow.concurrency).toBeUndefined();
  expect(deploy.concurrency.group).toContain("platform-registry-mutation");
  expect(deploy.concurrency.queue).toBeUndefined(); // The incumbent's scheduling policy did not change.
  expect(Object.keys(workflow.jobs)).toEqual(["admit", "maintain"]);
  expect(workflow.jobs.admit.environment).toBeUndefined();
  expect(workflow.jobs.admit.concurrency).toBeUndefined();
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
      [...expression.matchAll(/secrets\.([A-Z_]+)/gu)].map((match) => [`name:${step.name}#${index + 1}`, match[1]]),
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
  const bind = steps.find(({ name }) => name === "Bind the production DOKS state and current context");
  const apply = steps.find(({ name }) => name === "Execute the one production add-on maintenance attempt");
  const upload = steps.find(({ name }) => name === "Upload production add-on readback");
  const cleanup = steps.find(({ name }) => name === "Remove temporary production context and capture");
  const guard = steps.find(
    ({ name }) => name === "Verify the production dispatch before credentials and install locked root tooling",
  );
  expect(steps.indexOf(guard)).toBeLessThan(steps.indexOf(bind));
  expect(guard.run).toContain('[[ "$current_main" != "$RELEASE_REF"');
  expect(bind.run).toContain("-backend-config=key=doks/production.tfstate");
  expect(bind.run).toContain(`--expiry-seconds ${productionTiming.credentialMs / 1000}`);
  expect(workflow.jobs.maintain["timeout-minutes"]).toBe(productionTiming.jobMs / 60_000);
  expect(workflow.jobs.maintain.env.DOKS_ADMITTED_AT).toBe("${{ needs.admit.outputs.admitted_at }}");
  expect(workflow.jobs.maintain.env.KUBECONFIG).toBeUndefined();
  const kubeconfig = "${{ runner.temp }}/doks-production-maintenance.kubeconfig";
  expect(steps.filter((step) => step.env?.KUBECONFIG !== undefined)).toEqual([bind, apply, cleanup]);
  for (const step of [bind, apply, cleanup]) expect(step.env.KUBECONFIG).toBe(kubeconfig);
  expect(cleanup.if).toBe("always()");
  expect(apply.env.DIGITALOCEAN_ACCESS_TOKEN).toContain("!inputs.preflight_only");
  expect(upload).toMatchObject({ if: "inputs.preflight_only == false", with: { "if-no-files-found": "error" } });
  expect(
    steps
      .map(({ run }) => run)
      .filter(Boolean)
      .join("\n"),
  ).not.toMatch(/docker|registry login|terraform apply|platform-kubernetes-deployment/iu);
});

function admissionFixture() {
  const gitBash = "C:/Program Files/Git/bin/bash.exe";
  const bash = process.platform === "win32" && existsSync(gitBash) ? gitBash : "bash";
  const output = path.join(control().directory, "github-output");
  return (overrides) =>
    spawnSync(
      bash,
      [
        "--noprofile",
        "--norc",
        "-c",
        `
      gh() {
        [[ "$1 $2 $3 $4" == "api repos/chase-sets/chase-sets/git/ref/heads/main --jq .object.sha" ]] || return 1
        printf '%s\n' "$SYNTHETIC_MAIN"
      }
      ${workflow.jobs.admit.steps[0].run}
    `,
      ],
      {
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          ...dispatch(),
          SYNTHETIC_MAIN: source,
          GH_TOKEN: "synthetic-gh-token",
          GITHUB_OUTPUT: output,
          ...overrides,
        },
        encoding: "utf8",
      },
    );
}

const applyInputs = {
  PREFLIGHT_ONLY: "false",
  CONFIRM: "apply production cluster addons",
  EXPECTED_PLAN: "3".repeat(64),
};

test("actual unprivileged admission refuses dispatches other than exact confirmed first attempts on current main", () => {
  const run = admissionFixture();
  expect(run({}).status).toBe(0);
  expect(run(applyInputs).status).toBe(0);
  for (const overrides of [
    { CONFIRM: "apply production cluster addons" },
    { RELEASE_REF: "b".repeat(40) },
    { GITHUB_WORKFLOW_SHA: "b".repeat(40) },
    { GITHUB_RUN_ATTEMPT: "2" },
    { GITHUB_REF: "refs/heads/feature" },
    { GITHUB_EVENT_NAME: "push" },
    { SYNTHETIC_MAIN: "b".repeat(40) },
    { PREFLIGHT_ONLY: "false", CONFIRM: "apply production cluster addons" },
  ])
    expect(run(overrides).status, JSON.stringify(overrides)).toBe(1);
});

test("only an admitted apply can join the writer group without displacing a pending release under its declared policy", () => {
  const admit = admissionFixture();
  const writer = "platform-registry-mutation";
  const { maintain } = workflow.jobs;
  expect(maintain.needs).toBe("admit");
  expect(maintain.concurrency).toEqual({
    group:
      "${{ inputs.preflight_only && format('production-addon-preflight-{0}', github.run_id) || 'platform-registry-mutation' }}",
    "cancel-in-progress": false,
    queue: "max",
  });
  // Fixture of the incoming job's documented queue policy, not a hosted
  // assertion about later entrants using a different queue policy.
  const state = { active: "synthetic-release-running", pending: ["synthetic-release-pending"] };
  const dispatchJob = (inputs) => {
    if (admit(inputs).status !== 0) return null;
    const group = inputs.PREFLIGHT_ONLY === "false" ? writer : "production-addon-preflight-101";
    if (group === writer && state.pending.length < 100) state.pending.push("synthetic-maintenance-apply");
    return group;
  };
  const original = structuredClone(state);
  expect(dispatchJob({ ...applyInputs, CONFIRM: "unconfirmed" })).toBeNull();
  expect(dispatchJob({})).toBe("production-addon-preflight-101");
  expect(state).toEqual(original);
  expect(dispatchJob(applyInputs)).toBe(writer);
  expect(state).toEqual({
    active: original.active,
    pending: ["synthetic-release-pending", "synthetic-maintenance-apply"],
  });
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
    expect(preflight.kedaInventory).toHaveLength(enabled ? syntheticKedaResources.length : 0);
    expect(preflight.planned.every(({ valuesSHA256 }) => /^[0-9a-f]{64}$/u.test(valuesSHA256))).toBe(true);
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
      ...(enabled ? [["kubectl", "patch", "serviceaccount", kedaAccount]] : []),
    ]);
    expect(f.calls.some(([tool]) => tool === "curl")).toBe(enabled);
    expect(f.calls.some((call) => call.includes(kedaAccount))).toBe(enabled);
    const plans = planProductionMaintenance();
    expect(f.calls.filter(([tool, verb]) => tool === "helm" && verb === "template")).toHaveLength(12);
    for (const [index, [tool, verb, release]] of f.calls.entries()) {
      if (tool !== "helm" || verb !== "upgrade") continue;
      const step = plans.find((plan) => plan.release === release);
      expect(f.calls.slice(index - 4, index).map((call) => call.slice(0, 4))).toEqual([
        ["helm", ...step.renderArgs.slice(0, 3)],
        ["helm", "get", "hooks", release],
        ["helm", "get", "metadata", release],
        ["helm", "history", release, "--max"],
      ]);
      expect(f.calls[index - 4]).toEqual(["helm", ...step.renderArgs]);
    }
    if (enabled)
      expect(f.kedaObjects.get(kedaAccount).metadata.annotations).toEqual({
        [intentAnnotation]: "intended",
        "synthetic.example/foreign": "keep",
      });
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

test("an Argo predecessor advanced by the ingress write is not upgraded", async () => {
  const f = control();
  const preflight = await f.run();
  f.faults.advanceArgo = true;
  expect(await f.apply(preflight)).toEqual({ status: "refused", reason: "production-predecessor-changed" });
  expect(f.writes.filter(([tool]) => tool === "helm").map(([, , release]) => release)).toEqual([
    "ingress-nginx",
    "cert-manager",
  ]);
  expect(f.forbid).toEqual([]);
});

test("in-loop render drift after ingress blocks the Argo upgrade and following work", async () => {
  const f = control();
  const preflight = await f.run();
  expect(preflight.status).toBe("preflight");
  f.faults.driftArgoRenderAfterIngress = true;
  expect.soft(await f.apply(preflight)).toEqual({ status: "refused", reason: "production-rendered-values-changed" });
  expect(f.writes.map(([tool, verb, kind, name]) => [tool, verb, kind, tool === "kubectl" ? name : undefined])).toEqual(
    [
      ["helm", "upgrade", "ingress-nginx", undefined],
      ["helm", "upgrade", "cert-manager", undefined],
      ["kubectl", "patch", "secret", "digitalocean-dns-token"],
    ],
  );
  expect(f.forbid).toEqual([]);
});

test("in-loop same-count issuer rollback hook drift after ingress blocks the issuer upgrade and following work", async () => {
  const f = control({ enabled: true });
  f.faults.rollbackHook = "chase-sets-doks-ingress";
  const preflight = await f.run();
  expect(preflight.releases.at(-1)).toMatchObject({ revision: 5, rollbackHookEvents: 1 });
  f.faults.driftRollbackHookAfterIngress = true;
  expect.soft(await f.apply(preflight)).toEqual({ status: "refused", reason: "production-predecessor-changed" });
  expect(f.writes.map(([tool, verb, kind, name]) => [tool, verb, kind, tool === "kubectl" ? name : undefined])).toEqual(
    [
      ["helm", "upgrade", "ingress-nginx", undefined],
      ["helm", "upgrade", "cert-manager", undefined],
      ["kubectl", "patch", "secret", "digitalocean-dns-token"],
      ["helm", "upgrade", "argo-rollouts", undefined],
    ],
  );
  expect(f.forbid).toEqual([]);
});

test("same-count rollback hook drift between preflight and apply invalidates the reviewed plan", async () => {
  const f = control();
  f.faults.rollbackHook = "chase-sets-doks-ingress";
  const preflight = await f.run();
  f.faults.rollbackHookEvent = "post-rollback";
  const changed = await f.run();
  expect(changed.status).toBe("preflight");
  const { rollbackHooksSHA256: before, ...reviewed } = preflight.releases.at(-1);
  const { rollbackHooksSHA256: after, ...observed } = changed.releases.at(-1);
  expect(reviewed.rollbackHookEvents).toBe(1);
  expect(observed).toEqual(reviewed);
  expect(before).toMatch(/^[0-9a-f]{64}$/u);
  expect(after).toMatch(/^[0-9a-f]{64}$/u);
  expect(after).not.toBe(before);
  expect(changed.timing).toEqual(preflight.timing);
  expect(changed.planSHA256).not.toBe(preflight.planSHA256);
  expect(JSON.stringify([preflight, changed])).not.toMatch(/helm\.sh\/hook|pre-rollback|post-rollback/u);
  expect(await f.apply(preflight)).toEqual({ status: "refused", reason: "reviewed-production-plan-mismatch" });
  expect(f.writes).toEqual([]);
  expect(f.forbid).toEqual([]);
});

test("initial truncated rollback hook evidence refuses before any writes", async () => {
  const f = control();
  const noHooks = await f.run();
  expect(noHooks.status).toBe("preflight");
  expect(noHooks.releases.at(-1)).toMatchObject({
    rollbackHookEvents: 0,
    rollbackHooksSHA256: sha256(Buffer.alloc(0)),
  });
  f.faults.rollbackHook = "chase-sets-doks-ingress";
  f.faults.truncateRollbackHook = "initial";
  const initial = await f.run();
  const applied = await f.apply(initial.status === "preflight" ? initial : noHooks);
  const refusal = { status: "refused", reason: "production-ownership-unverified" };
  expect.soft({ status: initial.status, reason: initial.reason }).toEqual(refusal);
  expect.soft({ status: applied.status, reason: applied.reason }).toEqual(refusal);
  expect.soft(f.writes.filter(([tool]) => tool === "helm").length).toBe(0);
  expect(f.writes.length).toBe(0);
  expect(f.forbid).toHaveLength(0);
});

test("in-loop truncated rollback hook evidence blocks the issuer upgrade and following work", async () => {
  const f = control({ enabled: true });
  f.faults.rollbackHook = "chase-sets-doks-ingress";
  const preflight = await f.run();
  expect(preflight.status).toBe("preflight");
  expect(preflight.releases.at(-1).rollbackHookEvents).toBe(1);
  f.faults.truncateRollbackHook = "after-ingress";
  expect(await f.apply(preflight)).toEqual({ status: "refused", reason: "production-predecessor-changed" });
  expect(f.writes.map(([tool, verb, kind]) => [tool, verb, kind])).toEqual([
    ["helm", "upgrade", "ingress-nginx"],
    ["helm", "upgrade", "cert-manager"],
    ["kubectl", "patch", "secret"],
    ["helm", "upgrade", "argo-rollouts"],
  ]);
  expect(f.forbid).toHaveLength(0);
});

test.each([
  ["zero bytes", "", 0],
  [
    "multiple Helm hook manifests",
    syntheticHookDocument("pre-rollback, pre-upgrade", "before") +
      syntheticHookDocument("pre-rollback, POST-ROLLBACK", "after"),
    3,
  ],
  [
    "percent text in a literal annotation",
    `${syntheticHookDocument()}    synthetic.example/note: |\n      %YAML 1.2\n      %TAG not a directive\n`,
    1,
  ],
])("accepts complete rollback hook streams (%s)", async (_label, content, events) => {
  const f = control({ rollbackHookEventCount: events });
  f.faults.rollbackHook = "ingress-nginx";
  const output = Buffer.from(content);
  f.faults.rollbackHookOutput = output;
  const preflight = await f.run();
  expect(preflight.status).toBe("preflight");
  expect(preflight.releases[0]).toMatchObject({ rollbackHookEvents: events, rollbackHooksSHA256: sha256(output) });
  expect(await f.apply(preflight)).toMatchObject({ status: "candidate" });
  expect(f.writes).toHaveLength(5);
  expect(f.forbid).toEqual([]);
});

test.each([
  ["valid YAML directive", `%YAML 1.2\n${syntheticHookDocument("pre-rollback, pre-upgrade")}`],
  [
    "valid YAML and TAG directives between documents",
    `${syntheticHookDocument()}...\n%YAML 1.2\n%TAG !fixture! tag:synthetic.example,2026:\n${syntheticHookDocument("pre-rollback, POST-ROLLBACK")}`,
  ],
  ["duplicate YAML directive", `%YAML 1.2\n%YAML 1.2\n${syntheticHookDocument()}`],
  [
    "duplicate TAG handle",
    `%TAG !fixture! tag:synthetic.example,2026:\n%TAG !fixture! tag:synthetic.example,2027:\n${syntheticHookDocument()}`,
  ],
  ["malformed TAG handle", `%TAG fixture tag:synthetic.example,2026:\n${syntheticHookDocument()}`],
  ["trailing directive", `${syntheticHookDocument()}...\n%YAML 1.2\n`],
  [
    "multiple trailing directives",
    `${syntheticHookDocument()}...\n%YAML 1.2\n%TAG !fixture! tag:synthetic.example,2026:`,
  ],
  ["directive only", "%YAML 1.2\n"],
  [
    "directive separated from its document by an end marker",
    `${syntheticHookDocument()}...\n%YAML 1.2\n...\n${syntheticHookDocument("pre-upgrade")}`,
  ],
  ["stream error", `...\n${syntheticHookDocument()}`],
  ["directive warning", `%UNSUPPORTED synthetic-private-hook-output\n${syntheticHookDocument()}`],
  ["document warning", syntheticHookDocument("!synthetic-private-hook-output pre-rollback")],
  ["malformed YAML after a valid hook", `${syntheticHookDocument()}---\nsynthetic-private-hook-output: [`],
  ["invalid UTF-8 after a valid hook", Buffer.concat([Buffer.from(syntheticHookDocument()), Buffer.from([0xff])])],
  ["whitespace only", " \n"],
  ["comment only", "# synthetic-private-hook-output\n"],
  ["empty document after a valid hook", syntheticHookDocument() + missingHookDocument],
  ["explicit null document after a valid hook", `${syntheticHookDocument()}---\nnull\n`],
])("refuses unusable rollback hook content (%s) without exposing it", async (_label, content) => {
  const f = control();
  f.faults.rollbackHook = "chase-sets-doks-ingress";
  const valid = await f.run();
  expect(valid.status).toBe("preflight");
  f.faults.rollbackHookOutput = Buffer.from(content);
  const preflight = await f.run();
  const applied = await f.apply(preflight.status === "preflight" ? preflight : valid);
  const refusal = { status: "refused", reason: "production-ownership-unverified" };
  expect.soft({ status: preflight.status, reason: preflight.reason }).toEqual(refusal);
  expect.soft({ status: applied.status, reason: applied.reason }).toEqual(refusal);
  expect(f.writes).toHaveLength(0);
  expect(f.forbid).toEqual([]);
  expect(JSON.stringify([preflight, applied])).not.toMatch(/synthetic-private-hook-output|helm\.sh\/hook|%YAML|%TAG/u);
});

test("a changed rendered override with unchanged Helm metadata invalidates the reviewed fingerprint", async () => {
  const f = control();
  const preflight = await f.run();
  f.faults.renderOverride = true;
  const changed = await f.run();
  expect(changed.releases).toEqual(preflight.releases);
  expect(changed.planned[0].valuesSHA256).not.toBe(preflight.planned[0].valuesSHA256);
  expect(changed.planSHA256).not.toBe(preflight.planSHA256);
  expect(await f.apply(preflight)).toEqual({ status: "refused", reason: "reviewed-production-plan-mismatch" });
  expect(f.writes).toEqual([]);
  expect(f.forbid).toEqual([]);
  expect(valuesDigest({ list: [1, 2], nested: { b: 1, a: 2 } })).toBe(
    valuesDigest({ nested: { a: 2, b: 1 }, list: [1, 2] }),
  );
  expect(valuesDigest({ list: [1, 2] })).not.toBe(valuesDigest({ list: [2, 1] }));
});

test.each([
  ["kedaMissing", "production-ownership-unverified"],
  ["kedaReplaced", "reviewed-production-plan-mismatch"],
  ["kedaForeignOwner", "production-ownership-unverified"],
])("refuses %s on a pinned KEDA service account outside health checks before any mutation", async (fault, reason) => {
  const f = control({ enabled: true });
  const preflight = await f.run();
  expect(preflight.kedaInventory).toContainEqual({
    apiVersion: "v1",
    kind: "ServiceAccount",
    name: kedaAccount,
    namespace: "keda",
    uid: f.kedaObjects.get(kedaAccount).metadata.uid,
  });
  f.faults[fault] = true;
  expect(await f.apply(preflight)).toEqual({ status: "refused", reason });
  expect(f.writes).toEqual([]);
  expect(f.forbid).toEqual([]);
});

test.each(["replacement", "resourceVersion"])("KEDA CAS does not write over a racing %s", async (fault) => {
  const f = control({ enabled: true });
  const preflight = await f.run();
  f.faults.kedaPatchRace = fault;
  expect(await f.apply(preflight)).toEqual({ status: "refused", reason: "production-keda-apply-failed" });
  expect(f.calls.filter((call) => call[1] === "patch" && call.includes(kedaAccount))).toHaveLength(1);
  expect(f.writes.filter((call) => call.includes(kedaAccount))).toEqual([]);
  expect(f.kedaObjects.get(kedaAccount).metadata.annotations[intentAnnotation]).toBe("old");
  expect(f.forbid).toEqual([]);
});

test("final readback still checks out-of-health-subset KEDA identity", async () => {
  const f = control({ enabled: true });
  const preflight = await f.run();
  f.faults.kedaFinalUID = true;
  expect(await f.apply(preflight)).toEqual({ status: "refused", reason: "production-readback-unverified" });
  expect(f.writes.some((call) => call[1] === "patch" && call.includes(kedaAccount))).toBe(true);
  expect(f.forbid).toEqual([]);
});

test("KEDA declarative patches retain injected webhook trust and accept canonical CPU quantities", () => {
  const desired = { webhooks: [{ name: "synthetic-hook", failurePolicy: "Ignore" }] };
  const current = {
    webhooks: [{ name: "synthetic-hook", failurePolicy: "Fail", clientConfig: { caBundle: "c3ludGhldGlj" } }],
  };
  expect(kedaIntentPatch(current, desired)).toEqual([
    {
      op: "add",
      path: "/webhooks",
      value: [{ name: "synthetic-hook", failurePolicy: "Ignore", clientConfig: { caBundle: "c3ludGhldGlj" } }],
    },
  ]);
  expect(
    kedaIntentPatch(
      { containers: [{ name: "synthetic", resources: { limits: { cpu: "1" } } }] },
      { containers: [{ name: "synthetic", resources: { limits: { cpu: "1000m" } } }] },
    ),
  ).toEqual([]);
});

test("deadline refusal prevents the first write, or a later write if earlier work consumes the reserve", async () => {
  const f = control();
  const preflight = await f.run();
  expect(await f.apply(preflight, { DOKS_KUBE_REQUESTED_AT: "" })).toEqual({
    status: "refused",
    reason: "production-deadline-insufficient",
  });
  expect(await f.apply(preflight, { DOKS_ADMITTED_AT: String(epoch / 1000 - 25 * 60) })).toEqual({
    status: "refused",
    reason: "production-deadline-insufficient",
  });
  expect(f.writes).toEqual([]);
  f.faults.exhaustAfter = "ingress-nginx";
  expect(await f.apply(preflight)).toEqual({ status: "refused", reason: "production-deadline-insufficient" });
  expect(f.writes.map(([, , release]) => release)).toEqual(["ingress-nginx"]);
  expect(f.forbid).toEqual([]);
});

test.each([
  ["cert-manager", false],
  ["ingress-nginx", true],
])("keeps the subprocess alive through failed %s and native Helm rollback, then stops", async (release, withHook) => {
  const f = control();
  if (withHook) f.faults.rollbackHook = release;
  const preflight = await f.run();
  const { upgradeMs, upgradeHooksMs, rollbackMs, processMs } = preflight.timing[withHook ? 0 : 1];
  expect(rollbackMs).toBe(withHook ? 180_000 : 600_000);
  expect(upgradeMs + upgradeHooksMs + rollbackMs).toBeGreaterThan(15 * 60_000);
  expect(processMs).toBeGreaterThan(upgradeMs + upgradeHooksMs + rollbackMs);
  f.faults.delayedRollback = release;
  expect(await f.apply(preflight)).toEqual({ status: "refused", reason: "production-apply-failed" });
  expect(f.rollback).toEqual(["upgrade-failed", "native-rollback-finished"]);
  expect(f.writes.map(([, , name]) => name)).toEqual(withHook ? [release] : ["ingress-nginx", release]);
  expect(f.calls.some(([, verb]) => verb === "rollback")).toBe(false);
  expect(f.forbid).toEqual([]);
});

test.each(["stale", "missing", "uid", "final-uid"])(
  "a successful DNS Secret patch with %s persistence evidence does not emit a candidate",
  async (fault) => {
    const f = control();
    const preflight = await f.run();
    f.faults.dnsRead = fault;
    const result = await f.apply(preflight);
    expect(result).toEqual({ status: "refused", reason: "production-dns-persistence-unverified" });
    expect(f.writes).toHaveLength(fault === "final-uid" ? 5 : 3);
    expect(f.writes[2].slice(0, 4)).toEqual(["kubectl", "patch", "secret", "digitalocean-dns-token"]);
    for (const key of [dnsToken, encodedToken]) expect(JSON.stringify({ result, calls: f.calls })).not.toContain(key);
    expect(f.forbid).toEqual([]);
  },
);

test.each([
  [{ helmFailure: "cert-manager" }, "production-apply-failed", 2],
  [{ valuesDrift: true }, "production-readback-unverified", 5],
  [{ expireReadback: true }, "production-readback-unverified", 5],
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
  for (const { args, nativeWaitSeconds } of plan) {
    expect(args).toContain("--rollback-on-failure");
    expect(args[args.indexOf("--timeout") + 1]).toBe(`${nativeWaitSeconds}s`);
  }
  expect(() => planProductionMaintenance(planClusterAddons({ environment: "staging" }))).toThrow(/upgrade plan/u);
  const broken = planClusterAddons({ environment: "production" });
  broken.at(-1).command.push("--set", "previewWildcardCertificate.enabled=true");
  expect(() => planProductionMaintenance(broken)).toThrow(/upgrade plan/u);
});

const offlineKeda = process.env.DOKS_TEST_OFFLINE_KEDA;
if (offlineKeda !== undefined) {
  test("the archived KEDA pin enumerates all 24 declarative objects without provider calls", () => {
    expect(path.isAbsolute(offlineKeda)).toBe(true);
    const bytes = readFileSync(offlineKeda);
    expect(sha256(bytes)).toBe(productionKeda.sha256);
    const targets = planDirectKedaObjects(bytes);
    expect(targets).toHaveLength(24);
    expect(
      targets.every(({ desired }) => desired.metadata.labels["app.kubernetes.io/part-of"] === "keda-operator"),
    ).toBe(true);
    expect(
      targets.filter(({ identity }) => identity.name === "keda-operator").map(({ identity }) => identity.kind),
    ).toEqual(["ServiceAccount", "Role", "ClusterRole", "RoleBinding", "ClusterRoleBinding", "Service", "Deployment"]);
    expect(targets.find(({ identity }) => identity.namespace === "kube-system").identity).toMatchObject({
      kind: "RoleBinding",
      name: "keda-auth-reader",
    });
  });
}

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
    for (const [{ release, namespace, args, renderArgs, upgradeHookEvents }, archiveSha256] of plans.map(
      (step, index) => [
        step,
        [pinned.ingressNginx.sha256, productionCertManager.sha256, pinned.argoRollouts.sha256, undefined][index],
      ],
    )) {
      expect(
        await readChart(
          { reference: args[2], release, namespace, archiveSha256 },
          {
            maxBuffer: 8 * 1024 * 1024,
          },
        ),
      ).toMatch(/^[0-9a-f]{64}$/u);
      const values = decodeDoksValuesRender(renderHelm(renderArgs));
      const rendered = renderHelm(
        ["template", release, args[2], "--namespace", namespace, "--is-upgrade", ...renderArgs.slice(3, -2)],
        { maxBuffer: 8 * 1024 * 1024 },
      );
      const hooks = parseAllDocuments(rendered)
        .flatMap((doc) => String(doc.getIn(["metadata", "annotations", "helm.sh/hook"]) ?? "").split(","))
        .filter((event) => ["pre-upgrade", "post-upgrade"].includes(event.trim()));
      expect(hooks.length).toBeLessThanOrEqual(upgradeHookEvents);
      if (release === "chase-sets-doks-ingress") {
        expect(values.clusterIssuers.production.dns01).toEqual({ enabled: true, dnsZones: ["chasesets.com"] });
        expect(values.previewWildcardCertificate).toBeUndefined();
      }
    }
  });
}
