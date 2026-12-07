#!/usr/bin/env node
import { execFile } from "node:child_process";
import { lstat, mkdtemp, realpath, rmdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { buildDoksDnsTokenSecretManifest, pinned } from "./doks-cluster-addons.mjs";
import { helmOwns, verifyDoksDirectAddons } from "./lib/doks-addon-maintenance/direct-health.mjs";
import { decodeDoksValuesRender } from "./lib/doks-addon-maintenance/expected-values.mjs";
import {
  planProductionMaintenance,
  productionCertManager,
  productionKeda,
  sha256,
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
const dnsSecretFields =
  '{.apiVersion}{"|"}{.kind}{"|"}{.type}{"|"}{.metadata.name}{"|"}{.metadata.namespace}{"|"}{.metadata.uid}{"|"}{.metadata.resourceVersion}{"|"}{.metadata.labels.app\\.kubernetes\\.io/managed-by}{"|"}{.metadata.labels.app\\.kubernetes\\.io/component}{"|"}{.metadata.deletionTimestamp}';

function executeCommand(tool, args, { input, ...options }) {
  const result = execFileAsync(tool, args, options);
  result.child.stdin.on("error", () => {}); // The child exit remains authoritative.
  result.child.stdin.end(input);
  return result;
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
    version,
    appVersion,
    deployedAt: new Date(time).toISOString(),
  };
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
} = {}) {
  const target = admitted(env);
  if (!target) return unavailable("production-dispatch-refused");
  const { source, runId, preflight, kubeContext, clusterUID, argoRolloutsEnabled, kubeconfig } = target;
  const baseEnv = Object.fromEntries(Object.entries(env).filter(([key]) => localEnv.test(key)));
  const run = async (tool, args, options = {}) =>
    (
      await execute(tool, args, {
        cwd: root,
        encoding: "utf8",
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024,
        timeout: 20_000,
        ...options,
        env: { ...baseEnv, HELM_NO_PLUGINS: "1", HELM_DRIVER: "secret", ...options.env },
      })
    ).stdout;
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
  let phase = "production-target-unverified";
  let work;
  let manifestPath;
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
    if (!/^v4\./u.test((await run("helm", ["version", "--template", "{{.Version}}"])).trim()))
      return unavailable(phase);
    for (const { renderArgs } of plan) decodeDoksValuesRender(await run("helm", renderArgs));

    phase = "production-ownership-unverified";
    const releases = [];
    for (const step of plan) releases.push(await readFrontier(helm, step));
    const argo = releases.find(({ release }) => release === "argo-rollouts");
    if (
      argo.version !== plan.find(({ release }) => release === "argo-rollouts").version ||
      argo.appVersion !== pinned.argoRollouts.appVersion
    )
      return unavailable(phase);
    const identities = await assertHelmOwners(readKube);
    const dns = (
      await readKube([
        "get",
        "secret",
        "digitalocean-dns-token",
        "--namespace",
        "cert-manager",
        `--output=jsonpath=${dnsSecretFields}`,
      ])
    ).split("|");
    if (
      dns.length !== 10 ||
      dns.slice(0, 5).join("/") !== "v1/Secret/Opaque/digitalocean-dns-token/cert-manager" ||
      !uid.test(dns[5]) ||
      !/^[A-Za-z0-9._:-]{1,128}$/u.test(dns[6]) ||
      dns.slice(7).join("/") !== "doks-cluster-addons/production-dns01/"
    )
      return unavailable(phase);

    let kedaBytes;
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
      kedaBytes = await run(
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
    }
    const planned = plan.map(({ release, namespace, version }) => ({ release, namespace, version }));
    const planSHA256 = sha256(
      JSON.stringify({
        source,
        kubeContext,
        clusterUID,
        argoRolloutsEnabled,
        planned,
        releases,
        identities,
        secret: dns.slice(5, 7),
        keda: argoRolloutsEnabled ? keda.sha256 : null,
      }),
    );
    phase = "production-target-unverified";
    await assertCluster();
    if (!(await checkedMain())) return unavailable(phase);
    if (preflight)
      return { status: "preflight", source, clusterUID, argoRolloutsEnabled, planSHA256, planned, releases };
    if (env.EXPECTED_PLAN !== planSHA256) return unavailable("reviewed-production-plan-mismatch");

    phase = "production-apply-input-unavailable";
    if (typeof env.DIGITALOCEAN_ACCESS_TOKEN !== "string" || !/^[!-~]{8,512}$/u.test(env.DIGITALOCEAN_ACCESS_TOKEN))
      return unavailable(phase);
    const secret = buildDoksDnsTokenSecretManifest(env.DIGITALOCEAN_ACCESS_TOKEN, "production");
    if (argoRolloutsEnabled) {
      work = await mkdtemp(path.join(env.RUNNER_TEMP, "doks-keda-"));
      manifestPath = path.join(work, "keda.yaml");
      await writeFile(manifestPath, kedaBytes, { flag: "wx", mode: 0o600 });
    }
    phase = "production-apply-failed";
    for (const step of plan) {
      await helm(step.args, { timeout: 15 * 60_000 });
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
          ],
          {
            input: JSON.stringify([
              { op: "test", path: "/metadata/uid", value: dns[5] },
              { op: "test", path: "/metadata/resourceVersion", value: dns[6] },
              { op: "replace", path: "/data/access-token", value: secret.data["access-token"] },
            ]),
          },
        );
      }
    }
    if (argoRolloutsEnabled) {
      await writeKube(["apply", "--server-side", "--request-timeout=60s", "-f", manifestPath], { timeout: 65_000 });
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
    const capture = createDoksAddonMaintenanceReadback({
      kubeContext,
      clusterUID,
      kubeconfig,
      run,
      certManagerArchive: productionCertManager.path,
      renderHelm: (args, limits) => run("helm", args, limits),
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
  } finally {
    if (manifestPath) await unlink(manifestPath).catch(() => {});
    if (work) await rmdir(work).catch(() => {});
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
