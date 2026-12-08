#!/usr/bin/env node
import { execFile, spawn } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";
import { buildDoksDnsTokenSecretManifest, pinned } from "./doks-cluster-addons.mjs";
import { helmOwns, verifyDoksDirectAddons } from "./lib/doks-addon-maintenance/direct-health.mjs";
import { decodeDoksValuesRender } from "./lib/doks-addon-maintenance/expected-values.mjs";
import {
  planProductionMaintenance,
  kedaIntentPatch,
  planDirectKedaObjects,
  productionCertManager,
  productionHelmBudget,
  productionKeda,
  productionTiming,
  rollbackHookEvidence,
  sha256,
  valuesDigest,
} from "./lib/doks-addon-maintenance/production-plan.mjs";
import { createDoksAddonMaintenanceReadback } from "./lib/doks-addon-maintenance/readback.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const execFileAsync = promisify(execFile);
const repository = "chase-sets/chase-sets";
const workflow = `${repository}/.github/workflows/platform-production-cluster-addons.yml@refs/heads/main`;
const commit = /^(?!0{40}$)[0-9a-f]{40}$/u;
const uid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const revision = (value) => Number.isSafeInteger(value) && value > 0;
const localEnv = /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|HOME|USERPROFILE|LOCALAPPDATA|APPDATA|TEMP|TMP|TMPDIR)$/iu;
const unavailable = (reason) => ({ status: "refused", reason });
const resourceVersion = /^[A-Za-z0-9._:-]{1,128}$/u;
const dnsSecretFields =
  '{.apiVersion}{"|"}{.kind}{"|"}{.type}{"|"}{.metadata.name}{"|"}{.metadata.namespace}{"|"}{.metadata.uid}{"|"}{.metadata.resourceVersion}{"|"}{.metadata.labels.app\\.kubernetes\\.io/managed-by}{"|"}{.metadata.labels.app\\.kubernetes\\.io/component}{"|"}{.metadata.deletionTimestamp}';

function executeCommand(tool, args, { input, discardOutput, ...options }) {
  if (discardOutput) {
    // Helm output must not overflow an output buffer and interrupt its rollback.
    const { cwd, env, timeout, windowsHide } = options;
    return new Promise((resolve, reject) => {
      const child = spawn(tool, args, { cwd, env, windowsHide, stdio: "ignore" });
      const timer = setTimeout(() => child.kill("SIGKILL"), timeout);
      child.once("error", reject);
      child.once("close", (code) => {
        clearTimeout(timer);
        if (code === 0) resolve({ stdout: "" });
        else reject(new Error());
      });
    });
  }
  const result = execFileAsync(tool, args, options);
  result.child.stdin.on("error", () => {}); // The child exit remains authoritative.
  result.child.stdin.end(input);
  return result.catch(() => {
    throw new Error();
  }); // execFile errors can carry captured streams.
}

function deadline(env, now) {
  const epoch = (value) => (/^[1-9][0-9]{9}$/u.test(value ?? "") ? Number(value) * 1000 : NaN);
  const admittedAt = epoch(env.DOKS_ADMITTED_AT);
  const requestedAt = epoch(env.DOKS_KUBE_REQUESTED_AT);
  if (!(admittedAt <= requestedAt && requestedAt <= now)) return 0;
  return (
    Math.min(admittedAt + productionTiming.jobMs, requestedAt + productionTiming.credentialMs) -
    productionTiming.deadlineGuardMs
  );
}

function admitted(env) {
  const preflight = env.PREFLIGHT_ONLY === "true";
  const kubeconfig = env.KUBECONFIG;
  if (
    env.GITHUB_ACTIONS !== "true" ||
    env.GITHUB_REPOSITORY !== repository ||
    env.GITHUB_REF !== "refs/heads/main" ||
    env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
    env.GITHUB_WORKFLOW_REF !== workflow ||
    !commit.test(env.RELEASE_REF ?? "") ||
    env.GITHUB_SHA !== env.RELEASE_REF ||
    env.GITHUB_WORKFLOW_SHA !== env.RELEASE_REF ||
    !/^[1-9][0-9]{0,19}$/u.test(env.GITHUB_RUN_ID ?? "") ||
    env.GITHUB_RUN_ATTEMPT !== "1" ||
    !["true", "false"].includes(env.PREFLIGHT_ONLY) ||
    env.CONFIRM !== `${preflight ? "preflight" : "apply"} production cluster addons` ||
    (preflight ? env.EXPECTED_PLAN !== "" : !/^[0-9a-f]{64}$/u.test(env.EXPECTED_PLAN ?? "")) ||
    (!preflight && env.PRODUCTION_RELEASE_LOCKED !== "false") ||
    !uid.test(env.DOKS_CLUSTER_IDENTITY ?? "") ||
    !/^[a-z0-9][a-z0-9._:-]{0,252}$/iu.test(env.DOKS_KUBE_CONTEXT ?? "") ||
    !["true", "false"].includes(env.DOKS_ARGO_ROLLOUTS_ENABLED) ||
    !env.GH_TOKEN ||
    typeof kubeconfig !== "string" ||
    !path.isAbsolute(kubeconfig) ||
    kubeconfig.includes(path.delimiter) ||
    /^[\\/]{2}|[\u0000-\u001f\u007f]/u.test(kubeconfig) ||
    kubeconfig !== path.join(env.RUNNER_TEMP ?? "", "doks-production-maintenance.kubeconfig")
  )
    return null;
  return {
    source: env.RELEASE_REF,
    runId: env.GITHUB_RUN_ID,
    preflight,
    kubeContext: env.DOKS_KUBE_CONTEXT,
    clusterUID: env.DOKS_CLUSTER_IDENTITY,
    argoRolloutsEnabled: env.DOKS_ARGO_ROLLOUTS_ENABLED === "true",
    kubeconfig,
  };
}

async function readFrontier(readHelm, { release, namespace }) {
  const scope = ["--namespace", namespace, "--output=json"];
  const metadata = JSON.parse(await readHelm(["get", "metadata", release, ...scope]));
  const history = JSON.parse(await readHelm(["history", release, "--max", "1", ...scope]));
  const latest = Array.isArray(history) && history.length === 1 ? history[0] : null;
  const version = metadata?.version;
  const appVersion = metadata?.appVersion;
  const time = Date.parse(metadata?.deployedAt);
  if (
    metadata?.name !== release ||
    metadata.namespace !== namespace ||
    metadata.chart !== release ||
    metadata.status !== "deployed" ||
    !revision(metadata.revision) ||
    !/^v?[0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.+-]+)?$/u.test(version ?? "") ||
    !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,74}$/u.test(appVersion ?? "") ||
    !Number.isFinite(time) ||
    latest?.revision !== metadata.revision ||
    latest?.status !== "deployed" ||
    latest.chart !== `${release}-${version}` ||
    latest.app_version !== appVersion ||
    Math.floor(Date.parse(latest.updated) / 1000) !== Math.floor(time / 1000)
  )
    throw new Error();
  return {
    release,
    namespace,
    revision: metadata.revision,
    status: metadata.status,
    version,
    appVersion,
    deployedAt: new Date(time).toISOString(),
  };
}

async function readRollbackHooks(helm, { release, namespace, revision }) {
  return rollbackHookEvidence(
    await helm(["get", "hooks", release, "--namespace", namespace, "--revision", String(revision)], {
      encoding: "buffer",
    }),
  );
}

async function readKedaObject(readKube, { resource, identity, desired }) {
  const { apiVersion, kind, name, namespace } = identity;
  const target = [resource, name, ...(namespace ? ["--namespace", namespace] : [])];
  const object = JSON.parse(await readKube(["get", ...target, "--output=json"]));
  const metadata = object?.metadata;
  const annotations = metadata?.annotations ?? {};
  const labels = metadata?.labels ?? {};
  const declaredLabels = desired.metadata?.labels ?? {};
  if (
    object?.apiVersion !== apiVersion ||
    object.kind !== kind ||
    metadata?.name !== name ||
    (metadata.namespace ?? "") !== namespace ||
    !uid.test(metadata.uid ?? "") ||
    !resourceVersion.test(metadata.resourceVersion ?? "") ||
    metadata.deletionTimestamp != null ||
    Object.hasOwn(annotations, "meta.helm.sh/release-name") ||
    Object.hasOwn(annotations, "meta.helm.sh/release-namespace") ||
    ["app.kubernetes.io/name", "app.kubernetes.io/instance", "app.kubernetes.io/part-of"].some(
      (key) => labels[key] !== declaredLabels[key],
    ) ||
    (metadata.ownerReferences !== undefined &&
      (!Array.isArray(metadata.ownerReferences) || metadata.ownerReferences.length !== 0))
  )
    throw new Error();
  return { object, target, identity: { ...identity, uid: metadata.uid } };
}

async function assertHelmOwners(readKube) {
  const resources = [
    ["deployment.apps", "ingress-nginx-controller", "ingress-nginx", "ingress-nginx"],
    ...["cert-manager", "cert-manager-cainjector", "cert-manager-webhook"].map((name) => [
      "deployment.apps",
      name,
      "cert-manager",
      "cert-manager",
    ]),
    ["deployment.apps", "argo-rollouts", "argo-rollouts", "argo-rollouts"],
    ...["letsencrypt-staging", "letsencrypt-production"].map((name) => [
      "clusterissuer.cert-manager.io",
      name,
      "",
      "chase-sets-doks-ingress",
      "cert-manager",
    ]),
  ];
  const identities = [];
  for (const [kind, name, namespace, release, releaseNamespace = namespace] of resources) {
    const object = JSON.parse(
      await readKube(["get", kind, name, ...(namespace ? ["--namespace", namespace] : []), "--output=json"]),
    );
    const metadata = object?.metadata;
    const type = namespace ? ["apps/v1", "Deployment"] : ["cert-manager.io/v1", "ClusterIssuer"];
    if (
      object?.apiVersion !== type[0] ||
      object.kind !== type[1] ||
      metadata?.name !== name ||
      (metadata.namespace ?? "") !== namespace ||
      !uid.test(metadata.uid ?? "") ||
      metadata.deletionTimestamp != null ||
      !helmOwns(object, release, releaseNamespace) ||
      (metadata.ownerReferences !== undefined &&
        (!Array.isArray(metadata.ownerReferences) || metadata.ownerReferences.length !== 0)) ||
      (release === "ingress-nginx" && Object.hasOwn(metadata.annotations, "chasesets.com/ingress-apply-id"))
    )
      throw new Error();
    identities.push(metadata.uid);
  }
  return identities;
}

// Both paths go through the same read-only checks. Only the exact reviewed
// frontier can enter the write suffix, and only successful live readback can
// produce a candidate. All provider output stays inside the process boundary.
export async function runProductionAddonMaintenance({
  env = process.env,
  execute = executeCommand,
  keda = productionKeda,
  clock = { wall: Date.now, monotonic: () => performance.now() },
} = {}) {
  const target = admitted(env);
  if (!target) return unavailable("production-dispatch-refused");
  const { source, runId, preflight, kubeContext, clusterUID, argoRolloutsEnabled, kubeconfig } = target;
  const startedAt = clock.wall();
  const expiresAt = deadline(env, startedAt);
  const monotonicEnd = clock.monotonic() + (expiresAt - startedAt);
  let phaseEnd = Infinity;
  const remaining = () =>
    Math.floor(Math.min(expiresAt - clock.wall(), Math.min(monotonicEnd, phaseEnd) - clock.monotonic()));
  const reserve = (ms) => {
    if (remaining() < ms) throw new Error();
  };
  if (remaining() <= 0) return unavailable("production-deadline-insufficient");
  const baseEnv = Object.fromEntries(Object.entries(env).filter(([key]) => localEnv.test(key)));
  const run = async (tool, args, options = {}) => {
    const timeout = options.timeout ?? 20_000;
    const available = remaining();
    if (available < (options.discardOutput ? timeout : 1)) throw new Error();
    const result = await execute(tool, args, {
      cwd: root,
      encoding: "utf8",
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024,
      ...options,
      timeout: Math.min(timeout, available),
      killSignal: "SIGKILL",
      env: { ...baseEnv, HELM_NO_PLUGINS: "1", HELM_DRIVER: "secret", ...options.env },
    });
    reserve(1);
    return result.stdout;
  };
  const readKube = (args) =>
    run("kubectl", [...args, "--request-timeout=15s", `--context=${kubeContext}`, `--kubeconfig=${kubeconfig}`]);
  const writeKube = (args, options) =>
    run("kubectl", [...args, `--context=${kubeContext}`, `--kubeconfig=${kubeconfig}`], options);
  const helm = (args, options) =>
    run("helm", [...args, `--kube-context=${kubeContext}`, `--kubeconfig=${kubeconfig}`], options);
  const checkedMain = async () =>
    (
      await run("gh", ["api", `repos/${repository}/git/ref/heads/main`, "--jq", ".object.sha"], {
        env: { GH_TOKEN: env.GH_TOKEN, GH_PROMPT_DISABLED: "1" },
      })
    ).trim() === source;
  const assertCluster = async () => {
    const object = JSON.parse(await readKube(["get", "namespace", "kube-system", "--output=json"]));
    if (
      object?.apiVersion !== "v1" ||
      object.kind !== "Namespace" ||
      object.metadata?.name !== "kube-system" ||
      object.metadata.uid !== clusterUID ||
      object.metadata.deletionTimestamp != null ||
      object.status?.phase !== "Active"
    ) {
      throw new Error();
    }
  };
  const readDns = async (includeKey = false) => {
    const fields = includeKey ? `${dnsSecretFields}{"|"}{.data.access-token}` : dnsSecretFields;
    const parts = (
      await readKube([
        "get",
        "secret",
        "digitalocean-dns-token",
        "--namespace",
        "cert-manager",
        `--output=jsonpath=${fields}`,
      ])
    ).split("|");
    if (
      parts.length !== (includeKey ? 11 : 10) ||
      parts.slice(0, 5).join("/") !== "v1/Secret/Opaque/digitalocean-dns-token/cert-manager" ||
      !uid.test(parts[5]) ||
      !resourceVersion.test(parts[6]) ||
      parts.slice(7, 10).join("/") !== "doks-cluster-addons/production-dns01/"
    )
      throw new Error();
    return { uid: parts[5], resourceVersion: parts[6], key: includeKey ? parts[10] : undefined };
  };
  let phase = "production-target-unverified";
  try {
    const file = await lstat(kubeconfig);
    if (
      !file.isFile() ||
      (process.platform !== "win32" && (file.mode & 0o077) !== 0) ||
      path.relative(kubeconfig, await realpath(kubeconfig)) !== "" ||
      (await run("git", ["rev-parse", "HEAD"])).trim() !== source ||
      (await run("git", ["status", "--porcelain", "--untracked-files=no"])).trim() !== "" ||
      !(await checkedMain()) ||
      (await run("kubectl", [`--kubeconfig=${kubeconfig}`, "config", "current-context"])).trim() !== kubeContext
    )
      return unavailable(phase);
    await assertCluster();

    phase = "production-pinned-inputs-unverified";
    const plan = planProductionMaintenance();
    const helmVersion = (await run("helm", ["version", "--template", "{{.Version}}"])).trim();
    if (!/^v4\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/u.test(helmVersion)) return unavailable(phase);
    const renderedValues = new Map();
    const planned = [];
    for (const { release, namespace, version, renderArgs } of plan) {
      const output = await run("helm", renderArgs);
      const key = JSON.stringify(renderArgs);
      if (renderedValues.has(key)) throw new Error();
      renderedValues.set(key, output);
      planned.push({ release, namespace, version, valuesSHA256: valuesDigest(decodeDoksValuesRender(output)) });
    }

    phase = "production-ownership-unverified";
    const releases = [];
    for (const step of plan) {
      const predecessor = await readFrontier(helm, step);
      releases.push({ ...predecessor, ...(await readRollbackHooks(helm, predecessor)) });
    }
    const argo = releases.find(({ release }) => release === "argo-rollouts");
    if (
      argo.version !== plan.find(({ release }) => release === "argo-rollouts").version ||
      argo.appVersion !== pinned.argoRollouts.appVersion
    )
      return unavailable(phase);
    const identities = await assertHelmOwners(readKube);
    const dns = await readDns();
    const timing = plan.map((step, index) => productionHelmBudget(step, releases[index].rollbackHookEvents));

    let kedaTargets = [];
    const kedaInventory = [];
    if (argoRolloutsEnabled) {
      const inventory = JSON.parse(await helm(["list", "--all-namespaces", "--max", "256", "--output=json"]));
      if (
        !Array.isArray(inventory) ||
        inventory.length < releases.length ||
        inventory.length >= 256 ||
        inventory.some(
          (row) =>
            [row?.name, row?.namespace, row?.chart].some((field) => typeof field !== "string" || !field) ||
            row.namespace === "keda" ||
            row.name === "keda" ||
            /^keda(?:-|$)/iu.test(row.chart),
        )
      )
        return unavailable(phase);
      const direct = await verifyDoksDirectAddons({
        environment: "production",
        argoRolloutsEnabled,
        kubeContext,
        readKubectl: (args) => run("kubectl", [...args, `--kubeconfig=${kubeconfig}`]),
      });
      if (direct.status !== "verified") return unavailable(phase);
      phase = "production-pinned-inputs-unverified";
      const kedaBytes = await run(
        "curl",
        [
          "--fail",
          "--location",
          "--silent",
          "--proto",
          "=https",
          "--proto-redir",
          "=https",
          "--max-time",
          "120",
          "--max-filesize",
          "8388608",
          keda.url,
        ],
        {
          encoding: "buffer",
          timeout: 125_000,
          maxBuffer: 8 * 1024 * 1024,
        },
      );
      if (!Buffer.isBuffer(kedaBytes) || sha256(kedaBytes) !== keda.sha256) return unavailable(phase);
      kedaTargets = planDirectKedaObjects(kedaBytes);
      phase = "production-ownership-unverified";
      for (const target of kedaTargets) kedaInventory.push((await readKedaObject(readKube, target)).identity);
      if (new Set(kedaInventory.map(({ uid }) => uid)).size !== kedaInventory.length) return unavailable(phase);
    }
    const planSHA256 = sha256(
      JSON.stringify({
        source,
        kubeContext,
        clusterUID,
        helmVersion,
        argoRolloutsEnabled,
        planned,
        releases,
        identities,
        secret: { uid: dns.uid, resourceVersion: dns.resourceVersion },
        timing: { ...productionTiming, helm: timing },
        keda: argoRolloutsEnabled ? { sha256: keda.sha256, objects: kedaInventory } : null,
      }),
    );
    phase = "production-target-unverified";
    await assertCluster();
    if (!(await checkedMain())) return unavailable(phase);
    if (preflight)
      return {
        status: "preflight",
        source,
        clusterUID,
        argoRolloutsEnabled,
        planSHA256,
        planned,
        releases,
        timing,
        kedaInventory,
      };
    if (env.EXPECTED_PLAN !== planSHA256) return unavailable("reviewed-production-plan-mismatch");

    phase = "production-apply-input-unavailable";
    if (typeof env.DIGITALOCEAN_ACCESS_TOKEN !== "string" || !/^[!-~]{8,512}$/u.test(env.DIGITALOCEAN_ACCESS_TOKEN))
      return unavailable(phase);
    const secret = buildDoksDnsTokenSecretManifest(env.DIGITALOCEAN_ACCESS_TOKEN, "production");
    const verifyDns = async () => {
      const observed = await readDns(true);
      if (observed.uid !== dns.uid || observed.key !== secret.data["access-token"]) throw new Error();
    };
    const tailMs = productionTiming.readbackMs + (argoRolloutsEnabled ? productionTiming.kedaMs : 0);
    phase = "production-deadline-insufficient";
    reserve(Math.max(...timing.map(({ processMs }) => processMs)) + tailMs);
    for (const [index, step] of plan.entries()) {
      phase = "production-rendered-values-changed";
      const values = decodeDoksValuesRender(await run("helm", step.renderArgs));
      if (valuesDigest(values) !== planned[index].valuesSHA256) return unavailable(phase);

      phase = "production-predecessor-changed";
      const { rollbackHookEvents, rollbackHooksSHA256, ...reviewed } = releases[index];
      if (
        !isDeepStrictEqual(await readRollbackHooks(helm, reviewed), { rollbackHookEvents, rollbackHooksSHA256 }) ||
        !isDeepStrictEqual(await readFrontier(helm, step), reviewed)
      )
        return unavailable(phase);
      const { processMs } = timing[index];
      phase = "production-deadline-insufficient";
      reserve(processMs + tailMs + (step.release === "cert-manager" ? 50_000 : 0));
      phase = "production-apply-failed";
      await helm(step.args, { timeout: processMs, discardOutput: true });
      if (step.release === "cert-manager") {
        await writeKube(
          [
            "patch",
            "secret",
            "digitalocean-dns-token",
            "--namespace",
            "cert-manager",
            "--type=json",
            "--patch-file=/dev/stdin",
            "--request-timeout=30s",
            "--output=name",
          ],
          {
            timeout: 30_000,
            input: JSON.stringify([
              { op: "test", path: "/metadata/uid", value: dns.uid },
              { op: "test", path: "/metadata/resourceVersion", value: dns.resourceVersion },
              { op: "replace", path: "/data/access-token", value: secret.data["access-token"] },
            ]),
          },
        );
        phase = "production-dns-persistence-unverified";
        await verifyDns();
      }
    }
    if (argoRolloutsEnabled) {
      phase = "production-deadline-insufficient";
      reserve(tailMs);
      phase = "production-keda-apply-failed";
      phaseEnd = clock.monotonic() + productionTiming.kedaMs;
      for (const [index, entry] of kedaTargets.entries()) {
        const { object, target, identity } = await readKedaObject(readKube, entry);
        if (!isDeepStrictEqual(identity, kedaInventory[index])) return unavailable(phase);
        const patch = kedaIntentPatch(object, entry.desired);
        if (patch.length === 0) continue;
        await writeKube(
          ["patch", ...target, "--type=json", "--patch-file=/dev/stdin", "--request-timeout=15s", "--output=name"],
          {
            input: JSON.stringify([
              { op: "test", path: "/metadata/uid", value: identity.uid },
              { op: "test", path: "/metadata/resourceVersion", value: object.metadata.resourceVersion },
              ...patch,
            ]),
          },
        );
      }
      await writeKube(
        [
          "wait",
          "--for=condition=Established",
          "--timeout=120s",
          ...[
            "scaledobjects.keda.sh",
            "scaledjobs.keda.sh",
            "triggerauthentications.keda.sh",
            "clustertriggerauthentications.keda.sh",
            "cloudeventsources.eventing.keda.sh",
            "clustercloudeventsources.eventing.keda.sh",
          ].map((name) => `crd/${name}`),
        ],
        { timeout: 125_000 },
      );
      for (const name of ["keda-operator", "keda-metrics-apiserver", "keda-admission"]) {
        await writeKube(["rollout", "status", `deployment/${name}`, "--namespace", "keda", "--timeout=300s"], {
          timeout: 305_000,
        });
      }
      await writeKube(
        ["wait", "--for=condition=Available", "--timeout=120s", "apiservice/v1beta1.external.metrics.k8s.io"],
        { timeout: 125_000 },
      );
    }

    phase = "production-readback-unverified";
    phaseEnd = clock.monotonic() + productionTiming.readbackMs;
    const capture = createDoksAddonMaintenanceReadback({
      kubeContext,
      clusterUID,
      kubeconfig,
      run,
      certManagerArchive: productionCertManager.path,
      renderHelm: (args, limits) => {
        if (args[0] !== "template") return run("helm", args, limits);
        const output = renderedValues.get(JSON.stringify(args));
        if (output === undefined) throw new Error();
        return output;
      },
    });
    const observed = await capture({ environment: "production", kubeContext, clusterUID, argoRolloutsEnabled });
    if (
      observed.status !== "verified" ||
      observed.environment !== "production" ||
      observed.clusterUID !== clusterUID ||
      observed.releases.length !== releases.length
    )
      return unavailable(phase);
    const helmDeployments = releases.map(({ release, namespace, revision: before }) => {
      const [entry, ...duplicates] = observed.releases.filter((entry) => entry.release === release);
      if (
        duplicates.length ||
        entry?.namespace !== namespace ||
        !revision(entry.revision) ||
        entry.revision !== before + 1
      )
        throw new Error();
      return { release, namespace, revision: entry.revision, deployedAt: new Date(entry.deployedAt).toISOString() };
    });
    for (const [index, target] of kedaTargets.entries()) {
      const { object, identity } = await readKedaObject(readKube, target);
      if (!isDeepStrictEqual(identity, kedaInventory[index]) || kedaIntentPatch(object, target.desired).length)
        return unavailable(phase);
    }
    phase = "production-dns-persistence-unverified";
    await verifyDns();
    reserve(1);
    return {
      status: "candidate",
      receipt: {
        schema: "doks-production-addon-capture/v1",
        environment: "production",
        source: { commit: source, runId, attempt: "1" },
        clusterUID,
        argoRolloutsEnabled,
        planSHA256,
        helmDeployments,
      },
    };
  } catch {
    return unavailable(phase);
  }
}

if (process.argv[1] && path.relative(process.argv[1], fileURLToPath(import.meta.url)) === "") {
  const result =
    process.argv.length === 2 ? await runProductionAddonMaintenance() : unavailable("production-dispatch-refused");
  if (result.status === "refused") {
    process.stderr.write(`${result.reason}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write(`${JSON.stringify(result)}\n`);
  }
}
