import { execFileSync, spawn as spawnCommand } from "node:child_process";
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";

const roles = ["platform-api", "platform-worker"];
const nativeApi = "platform-api-native";
// A native host stands beside the TypeScript program or in its place, in the same image.
const nativeRoles = new Map([
  [nativeApi, "platform-api"],
  ["platform-worker-native", "platform-worker"],
]);
const roleOf = new Map([...roles.map((role) => [role, role]), ...nativeRoles]);
const environments = ["staging", "production"];
// pnpm v11's automatic install runs a nested pnpm without the parent's flags.
const podPnpmExec = [
  "env",
  "pnpm_config_reporter=silent",
  "pnpm",
  "--silent",
  "--filter",
  "@chase-sets/app-platform-api",
  "exec",
  "tsx",
];
const activationCommand = "scripts/activate-agent-grant-revocation.mts";
const apiDirectory = "deployables/platform-api";
const activationBundle = "dist/activate-agent-grant-revocation.js";
// The read runs in the pod of the release being replaced, whose image may predate the bundle. Only a missing bundle
// starts the source: one that exists and fails must refuse, so nothing after `then` can reach the last line.
const podStatusCommand = [
  "sh",
  "-c",
  [
    `if [ -e ${apiDirectory}/${activationBundle} ]; then`,
    `  cd ${apiDirectory} || exit 1`,
    `  exec node --enable-source-maps ${activationBundle} --status`,
    "fi",
    'exec "$@"',
  ].join("\n"),
  "sh",
  ...podPnpmExec,
  activationCommand,
  "--status",
];
// The API's native program answers these questions in the same words. It cannot turn revocations on. Every container of
// the image has it, so it answers for the worker as well, as the API's TypeScript commands do.
const nativeApiProgram = "/usr/local/bin/chase-sets-platform-api";
const nativeRevocationCommand = [nativeApiProgram, "activate-agent-grant-revocation"];
const nativeStatusCommand = [...nativeRevocationCommand, "--status"];
const sessionGenerationScript = "scripts/report-session-generation-capability.mts";
const nativeSessionGenerationCommand = [
  nativeApiProgram,
  "report-session-generation-capability",
  "/usr/local/share/chase-sets/schema.json",
];
const component = "app.kubernetes.io/component";
const sha = /^[a-f0-9]{40}$/;
const digestPattern = /^sha256:[a-f0-9]{64}$/;
const instantPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const refusalCodes = new Set([
  "revocation_activation_arguments_invalid",
  "revocation_activation_command_missing",
  "revocation_activation_conflict",
  "revocation_activation_unconfirmed",
  "revocation_census_incomplete",
  "revocation_census_invalid_member",
  "revocation_census_unsupported_member",
  "revocation_command_protocol_invalid",
  "revocation_environment_invalid",
  "revocation_floor_invalid",
  "revocation_floor_missing",
  "revocation_membership_changed",
  "revocation_namespace_invalid",
  "revocation_release_identity_invalid",
  "revocation_rollback_floor",
  "revocation_status_api_pod_missing",
  "revocation_status_command_refused",
  "revocation_status_exec_failed",
  "revocation_status_exec_forbidden",
  "revocation_status_exec_timeout",
  "revocation_status_exec_unauthorized",
  "revocation_status_pods_failed",
  "revocation_status_pods_forbidden",
  "revocation_status_pods_invalid",
  "revocation_status_pods_timeout",
  "revocation_status_pods_unauthorized",
  "revocation_status_response_invalid",
  "revocation_status_unwritten",
  // Codes emitted by the in-pod Identity CLI, including older serving releases.
  "revocation_activation_authority_required",
  "revocation_activation_database_missing",
  "revocation_activation_environment_mismatch",
  "revocation_activation_proof_missing",
  "revocation_activation_refused",
  "revocation_dormant_request_unresolved",
  "revocation_status_database_auth_failed",
  "revocation_status_database_connection_failed",
  "revocation_status_database_permission_denied",
  "revocation_status_database_query_cancelled",
  "revocation_status_database_read_failed",
  "revocation_status_database_schema_missing",
  "revocation_support_floor",
]);
const recoveryRunner = "auth.agent-grant-revocation-recovery";
// Auth's Session Generation floor (bounded-contexts/auth/features/sessions/domain/session-generation.ts).
// The scripts test pins these equal to Auth's own exports; each pod reports them from its compiled code.
export const SESSION_GENERATION_FLOOR_ACTION = "capture-session-generation-floor";
export const SESSION_GENERATION_REPORT_SCHEMA = "auth-session-generation-capability/v1";
export const SESSION_GENERATION_CAPABILITY_FLOOR = 1;
export const SESSION_GENERATION_SCHEMA_MIGRATION_ID = "20261102_auth_session_generation";
const logWindow = { since: "5m", tail: 200, overflowTail: 8000, maxPods: 100 };
// Kubernetes refuses an object whose annotations exceed 256 KiB, and `kubectl apply` stores the digests three times
// there. Without a bound, enough releases would make every later `prepare` fail.
export const ADMITTED_DIGEST_LIMIT = 1000;
const failureCategories = new Set([
  "pod_exec",
  "rbac",
  "database_connectivity",
  "schema_permission",
  "application",
  "unknown",
]);

export function proofDigest(proof) {
  const keys = [...Object.keys(proof), ...Object.keys(proof.replicas[0])].sort();
  return createHash("sha256").update(JSON.stringify(proof, keys)).digest("hex");
}

function lastJsonObject(text) {
  for (const line of text.trim().split(/\r?\n/).reverse()) {
    if (!line.trimStart().startsWith("{")) continue;
    try {
      return JSON.parse(line);
    } catch {
      // pnpm can print non-JSON lines around the script's single-line response.
    }
  }
  return null;
}

function lastRefusalLine(text) {
  return text
    .slice(-4096)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => refusalCodes.has(line))
    .at(-1);
}

function lastDiagnosticLine(text) {
  return text
    .slice(-4096)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter((value) => value?.schemaVersion === "agent-grant-revocation-diagnostic/v1")
    .at(-1);
}

// Only an allowlisted code crosses the CLI boundary; raw kubectl, git and pod errors can carry secrets.
export function refusalCode(error) {
  if (error instanceof Error && refusalCodes.has(error.message)) return error.message;
  return lastRefusalLine(typeof error?.stderr === "string" ? error.stderr : "") ?? "revocation_release_refused";
}

export function sqlstateClass(error) {
  const code = error && typeof error === "object" ? error.code : undefined;
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code.slice(0, 2) : "unknown";
}

export function failureCategory(error) {
  const candidate = error && typeof error === "object" ? error.failureCategory : undefined;
  return typeof candidate === "string" && failureCategories.has(candidate) ? candidate : "unknown";
}

function diagnosticFromError(error) {
  const value = error && typeof error === "object" ? error.diagnostic : undefined;
  if (!value || typeof value !== "object") return null;
  return {
    identity: {
      state: ["activated", "dormant", "unknown"].includes(value.identity?.state) ? value.identity.state : "unknown",
    },
    sqlstateClass: /^[0-9A-Z]{2}$/.test(value.sqlstateClass ?? "") ? value.sqlstateClass : "unknown",
    failureCategory: failureCategories.has(value.failureCategory) ? value.failureCategory : "unknown",
  };
}

export function diagnosticRecord({ options, refusal, failure, identityState = "unknown" }) {
  const inherited = diagnosticFromError(failure);
  const statusIdentityState = ["activated", "dormant", "unknown"].includes(identityState) ? identityState : "unknown";
  const childIdentityState = inherited?.identity?.state;
  const identity = ["activated", "dormant"].includes(childIdentityState)
    ? inherited.identity
    : { state: statusIdentityState };
  return {
    schemaVersion: "agent-grant-revocation-diagnostic/v1",
    evidenceId: /^\d+\/\d+$/.test(options.evidenceId ?? "") ? options.evidenceId : "unknown/unknown",
    environment: options.environment,
    releaseCommit: options.releaseCommit,
    imageDigest: options.imageDigest,
    identity,
    code: refusal ?? "revocation_activation_succeeded",
    sqlstateClass: inherited?.sqlstateClass ?? sqlstateClass(failure),
    failureCategory: inherited?.failureCategory ?? failureCategory(failure),
  };
}

/**
 * One pod's Session Generation capability as its own compiled Auth code
 * reported it, or null when it cannot satisfy the floor at this release.
 */
function sessionGenerationReportOf(report, releaseCommit) {
  if (
    report?.schemaVersion !== SESSION_GENERATION_REPORT_SCHEMA ||
    !Number.isSafeInteger(report.capabilityVersion) ||
    report.capabilityVersion < SESSION_GENERATION_CAPABILITY_FLOOR ||
    report.commit !== releaseCommit ||
    typeof report.release !== "string" ||
    !report.release ||
    !Array.isArray(report.schemaLedger) ||
    !report.schemaLedger.every((migrationId) => typeof migrationId === "string") ||
    !report.schemaLedger.includes(SESSION_GENERATION_SCHEMA_MIGRATION_ID)
  )
    return null;
  return {
    release: report.release,
    schemaLedger: [...report.schemaLedger],
    sessionGenerationCapability: report.capabilityVersion,
  };
}

function servingContainers(pod) {
  return pod?.spec?.containers?.filter((container) => roleOf.has(container.name)) ?? [];
}

/** The container that a pod's questions go to: the TypeScript one while the pod has it, else the native host. */
function answeringContainer(pod) {
  const containers = servingContainers(pod);
  return containers.find((container) => roles.includes(container.name)) ?? containers[0];
}

/**
 * Census of every serving `platform-api` / `platform-worker` pod. With
 * `sessionGeneration` (pod uid -> that pod's capability report) it is the
 * Session Generation floor receipt: each member must report the capability,
 * this release commit, the shared release, and a schema ledger carrying the
 * floor migration. Without it, the Agent Grant revocation census is unchanged.
 */
export function captureServingSet({
  pods,
  environment,
  namespace,
  releaseCommit,
  imageDigest,
  evidenceId,
  fenceId,
  support,
  sessionGeneration,
  now = new Date(),
}) {
  if (!environments.includes(environment)) throw new Error("revocation_environment_invalid");
  if (
    !sha.test(releaseCommit) ||
    !digestPattern.test(imageDigest) ||
    !Array.isArray(pods?.items) ||
    pods.metadata?.continue
  )
    throw new Error("revocation_census_incomplete");
  const replicas = [];
  for (const pod of pods.items) {
    const containers = servingContainers(pod);
    if (!containers.length && !roles.includes(pod.metadata?.labels?.[component])) continue;
    const names = new Set(containers.map((container) => container.name));
    const podRoles = new Set([...names].map((name) => roleOf.get(name)));
    if (
      podRoles.size !== 1 ||
      names.size !== containers.length ||
      pod.metadata?.namespace !== namespace ||
      !pod.metadata.uid ||
      !pod.metadata.name
    )
      throw new Error("revocation_census_invalid_member");
    const runsRelease = (container) => {
      const statuses = pod.status?.containerStatuses?.filter((status) => status.name === container.name) ?? [];
      return (
        statuses.length === 1 &&
        statuses[0].ready &&
        statuses[0].state?.running &&
        container.image.endsWith(`@${imageDigest}`) &&
        statuses[0].imageID?.endsWith(`@${imageDigest}`)
      );
    };
    const generation = sessionGeneration
      ? sessionGenerationReportOf(sessionGeneration.get(pod.metadata.uid), releaseCommit)
      : null;
    if (
      pod.status?.phase !== "Running" ||
      !containers.every(runsRelease) ||
      (sessionGeneration ? !generation : support.get(pod.metadata.uid) !== 1)
    )
      throw new Error("revocation_census_unsupported_member");
    replicas.push({
      id: pod.metadata.name,
      uid: pod.metadata.uid,
      role: [...podRoles][0],
      commit: releaseCommit,
      digest: imageDigest,
      ...(generation ?? { supportVersion: 1 }),
    });
  }
  replicas.sort((a, b) => a.id.localeCompare(b.id));
  if (
    !roles.every((role) => replicas.some((replica) => replica.role === role)) ||
    replicas.length > 500 ||
    new Set(replicas.map((replica) => replica.id)).size !== replicas.length
  )
    throw new Error("revocation_census_incomplete");
  if (sessionGeneration && new Set(replicas.map((replica) => replica.release)).size !== 1)
    throw new Error("revocation_census_unsupported_member");
  return {
    environment,
    namespace,
    releaseCommit,
    imageDigest,
    evidenceId,
    fenceId,
    capturedAt: now.toISOString(),
    expectedReplicas: replicas.map((replica) => replica.id),
    replicas,
    ...(sessionGeneration
      ? {
          sessionGenerationFloor: {
            capabilityVersion: SESSION_GENERATION_CAPABILITY_FLOOR,
            schemaMigrationId: SESSION_GENERATION_SCHEMA_MIGRATION_ID,
            release: replicas[0].release,
          },
        }
      : {}),
  };
}

function servingMemberUids(pods) {
  return (pods.items ?? [])
    .filter((pod) => servingContainers(pod).length > 0 || roles.includes(pod.metadata?.labels?.[component]))
    .map((pod) => pod.metadata?.uid)
    .sort();
}

/**
 * Session Generation floor receipt: asks every serving pod's own compiled
 * Auth code for its capability, then re-reads membership so no pod joins or
 * leaves between the reports and the census. Advance waits on this receipt.
 */
function captureSessionGenerationFloor(options, { run, now }) {
  const readPods = () => JSON.parse(run("kubectl", podListArgs(options.namespace)));
  const initial = readPods();
  const reports = new Map();
  for (const pod of initial.items ?? []) {
    const container = answeringContainer(pod);
    if (!container) continue;
    reports.set(
      pod.metadata.uid,
      lastJsonObject(
        run("kubectl", [
          "exec",
          "-n",
          options.namespace,
          pod.metadata.name,
          "-c",
          container.name,
          "--",
          ...(nativeRoles.has(container.name)
            ? nativeSessionGenerationCommand
            : [...podPnpmExec, sessionGenerationScript]),
        ]),
      ),
    );
  }
  const current = readPods();
  if (JSON.stringify(servingMemberUids(initial)) !== JSON.stringify(servingMemberUids(current)))
    throw new Error("revocation_membership_changed");
  return captureServingSet({
    ...options,
    pods: current,
    fenceId: SESSION_GENERATION_FLOOR_ACTION,
    sessionGeneration: reports,
    now,
  });
}

export function admissionResources({ namespace, minimumCommit, imageDigests, frozen }) {
  if (
    !/^[a-z0-9-]{1,63}$/.test(namespace) ||
    !sha.test(minimumCommit) ||
    !imageDigests.length ||
    imageDigests.some((digest) => !digestPattern.test(digest))
  )
    throw new Error("revocation_floor_invalid");
  const name = `agent-grant-revocation-${namespace}`;
  // Oldest first, a repeated digest at its latest position, so the bound drops the releases furthest back.
  const digests = [...new Set([...imageDigests].reverse())].slice(0, ADMITTED_DIGEST_LIMIT).reverse();
  const isServing = `c.name in [${[...roleOf.keys()].map((container) => `'${container}'`).join(", ")}]`;
  return [
    {
      apiVersion: "admissionregistration.k8s.io/v1",
      kind: "ValidatingAdmissionPolicy",
      metadata: {
        name,
        annotations: {
          "chase-sets.com/revocation-minimum-commit": minimumCommit,
          "chase-sets.com/revocation-image-digests": JSON.stringify(digests),
        },
      },
      spec: {
        failurePolicy: "Fail",
        matchConstraints: {
          resourceRules: [
            { apiGroups: [""], apiVersions: ["v1"], operations: ["CREATE", "UPDATE", "DELETE"], resources: ["pods"] },
          ],
        },
        variables: [{ name: "pod", expression: "request.operation == 'DELETE' ? oldObject : object" }],
        matchConditions: [
          {
            name: "revocation-runtime",
            expression: `(request.operation == 'DELETE' ? oldObject : object).spec.containers.exists(c, ${isServing})`,
          },
        ],
        validations: [
          {
            expression: frozen
              ? "false"
              : `request.operation == 'DELETE' || variables.pod.spec.containers.filter(c, ${isServing}).all(c, ${JSON.stringify(digests)}.exists(d, c.image.endsWith('@' + d)))`,
            message: frozen
              ? "Agent Grant revocation membership is fenced for activation"
              : "Agent Grant revocation requires a floor-compatible immutable image",
          },
        ],
      },
    },
    {
      apiVersion: "admissionregistration.k8s.io/v1",
      kind: "ValidatingAdmissionPolicyBinding",
      metadata: { name },
      spec: {
        policyName: name,
        validationActions: ["Deny"],
        matchResources: { namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": namespace } } },
      },
    },
  ];
}

function runCommand(file, args, input) {
  return execFileSync(file, args, {
    encoding: "utf8",
    input,
    maxBuffer: 4 * 1024 * 1024,
    timeout: 60_000,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * Lists every pod that can still serve. A pod whose phase is Failed or Succeeded
 * never runs again, and evicted pods stay listed for days: enough of them
 * overflow the output limit above and would stop every later release.
 */
function podListArgs(namespace) {
  return [
    "get",
    "pods",
    "-n",
    namespace,
    "--field-selector=status.phase!=Failed,status.phase!=Succeeded",
    "--chunk-size=0",
    "-o",
    "json",
  ];
}

/** Reads the admission policy. It answers nothing where revocation was never activated. */
export function floorArgs(namespace) {
  return [
    "get",
    "validatingadmissionpolicy",
    `agent-grant-revocation-${namespace}`,
    "--ignore-not-found",
    "-o",
    "json",
  ];
}

function readFloor(namespace, run) {
  const raw = run("kubectl", floorArgs(namespace));
  return raw.trim() ? JSON.parse(raw) : null;
}

/**
 * Refuses a Helm rollback whose pods the admission policy would deny. Helm replaces the worker by stopping it first,
 * so such a rollback would leave the release without one. `policy` is what `kubectl` printed for `floorArgs`. Unlike
 * `check-rollback` this needs no running pod, and it changes nothing.
 */
export function assertFloorAdmitsImage(policy, imageDigest, label) {
  if (!policy.trim()) return;
  let digests;
  let frozen;
  try {
    const { metadata, spec } = JSON.parse(policy);
    digests = JSON.parse(metadata.annotations["chase-sets.com/revocation-image-digests"]);
    frozen = spec.validations.some(({ expression }) => expression === "false");
  } catch {
    // Handled with the other policies that say nothing usable.
  }
  if (!Array.isArray(digests) || !digests.length || !digests.every((digest) => digestPattern.test(digest)))
    throw new Error("revocation_floor_invalid: the Agent Grant admission policy names no usable list of images.");
  if (frozen)
    throw new Error(
      "revocation_rollback_floor: an unfinished Agent Grant activation has fenced every runtime pod. Run check-rollback, which removes the fence if revocation is dormant.",
    );
  if (!digests.includes(imageDigest))
    throw new Error(`revocation_rollback_floor: ${label} runs an image that the Agent Grant admission policy denies.`);
}

function assertCompatible(commit, minimumCommit, run) {
  if (!sha.test(commit) || !sha.test(minimumCommit)) throw new Error("revocation_rollback_floor");
  run("git", ["merge-base", "--is-ancestor", minimumCommit, commit]);
  const source = run("git", [
    "show",
    `${commit}:bounded-contexts/identity/features/agent-grants/api/revocation-floor.ts`,
  ]);
  if (!source.includes("AGENT_GRANT_REVOCATION_SUPPORT_VERSION = 1;")) throw new Error("revocation_rollback_floor");
}

function installFloor(resources, run) {
  for (const resource of resources) run("kubectl", ["apply", "-f", "-"], JSON.stringify(resource));
  const policy = JSON.parse(
    run("kubectl", ["get", "validatingadmissionpolicy", resources[0].metadata.name, "-o", "json"]),
  );
  run("kubectl", [
    "wait",
    `validatingadmissionpolicy/${policy.metadata.name}`,
    `--for=jsonpath={.status.observedGeneration}=${policy.metadata.generation}`,
    "--timeout=60s",
  ]);
  const observed = JSON.parse(run("kubectl", ["get", "validatingadmissionpolicy", policy.metadata.name, "-o", "json"]));
  if (observed.status?.typeChecking?.expressionWarnings?.length) throw new Error("revocation_floor_invalid");
  return observed;
}

function readStatusJson(run, args, step) {
  let output;
  try {
    output = run("kubectl", args);
  } catch (error) {
    const stderr = typeof error?.stderr === "string" ? error.stderr : "";
    const refused = refusalCode(error);
    const forbidden = /^Error from server \(Forbidden\):/m.test(stderr);
    const unauthorized = /^error: You must be logged in to the server \(Unauthorized\)/m.test(stderr);
    const failure = new Error(
      refused === "revocation_activation_refused"
        ? "revocation_status_command_refused"
        : refused !== "revocation_release_refused"
          ? refused
          : `revocation_status_${step}_${forbidden ? "forbidden" : unauthorized ? "unauthorized" : error?.code === "ETIMEDOUT" ? "timeout" : "failed"}`,
    );
    failure.failureCategory = forbidden || unauthorized ? "rbac" : step === "exec" ? "pod_exec" : "unknown";
    const diagnostic = diagnosticFromError({ diagnostic: lastDiagnosticLine(stderr) });
    if (diagnostic) failure.diagnostic = diagnostic;
    throw failure;
  }
  try {
    return step === "exec" ? lastJsonObject(output) : JSON.parse(output);
  } catch {
    throw new Error(step === "pods" ? "revocation_status_pods_invalid" : "revocation_status_response_invalid");
  }
}

function activationStatus(namespace, run) {
  const pods = readStatusJson(run, podListArgs(namespace), "pods");
  if (!Array.isArray(pods?.items)) throw new Error("revocation_status_pods_invalid");
  // While any pod has the TypeScript container, it is asked. Its image may predate the native command.
  const running = (name) =>
    pods.items.find(
      (pod) => pod?.status?.phase === "Running" && pod.spec?.containers?.some((container) => container.name === name),
    );
  const [name, command] = running("platform-api")
    ? ["platform-api", podStatusCommand]
    : [nativeApi, nativeStatusCommand];
  const pod = running(name);
  if (!pod?.metadata?.name) throw new Error("revocation_status_api_pod_missing");
  const status = readStatusJson(
    run,
    ["exec", "-n", namespace, pod.metadata.name, "-c", name, "--", ...command],
    "exec",
  );
  if (!["activated", "dormant"].includes(status?.state)) throw new Error("revocation_status_response_invalid");
  const servingImages = pods.items.flatMap((pod) => servingContainers(pod).map((container) => String(container.image)));
  return { ...status, servingImages };
}

function releaseUnactivatedFence(namespace, run) {
  if (activationStatus(namespace, run).state !== "dormant") return;
  const name = `agent-grant-revocation-${namespace}`;
  run("kubectl", ["delete", "validatingadmissionpolicybinding", name, "--ignore-not-found"]);
  run("kubectl", ["delete", "validatingadmissionpolicy", name, "--ignore-not-found"]);
}

function durableFloor(namespace, run) {
  const floor = readFloor(namespace, run);
  if (floor) return { floor };
  let status;
  try {
    status = activationStatus(namespace, run);
  } catch (error) {
    // A first support rollout may have no pod that can report activation.
    return { floor: null, decisionIdentity: { state: "unknown", code: refusalCode(error) } };
  }
  return {
    floor:
      status.state === "activated"
        ? admissionResources({
            namespace,
            minimumCommit: status.proof?.releaseCommit,
            imageDigests: [status.proof?.imageDigest],
            frozen: false,
          })[0]
        : null,
  };
}

function checkRollback(namespace, commit, run) {
  const { floor } = durableFloor(namespace, run);
  if (floor && activationStatus(namespace, run).state === "dormant") {
    releaseUnactivatedFence(namespace, run);
    return;
  }
  if (floor) assertCompatible(commit, floor.metadata.annotations["chase-sets.com/revocation-minimum-commit"], run);
}

function prepare(options, run) {
  const { floor, decisionIdentity } = durableFloor(options.namespace, run);
  if (!floor) return decisionIdentity;
  const { state, servingImages } = activationStatus(options.namespace, run);
  if (state === "dormant") {
    releaseUnactivatedFence(options.namespace, run);
    return;
  }
  const minimumCommit = floor.metadata.annotations["chase-sets.com/revocation-minimum-commit"];
  assertCompatible(options.releaseCommit, minimumCommit, run);
  const imageDigests = JSON.parse(floor.metadata.annotations["chase-sets.com/revocation-image-digests"]);
  // However many releases have failed since, what is serving now must survive a reschedule or a rollback.
  const serving = imageDigests.filter((digest) => servingImages.some((image) => image.endsWith(`@${digest}`)));
  installFloor(
    admissionResources({
      namespace: options.namespace,
      minimumCommit,
      imageDigests: [...imageDigests, ...serving, options.imageDigest],
      frozen: false,
    }),
    run,
  );
}

async function activate(options, { run, spawn }) {
  const floor = readFloor(options.namespace, run);
  const status = activationStatus(options.namespace, run);
  if (status.state === "activated") {
    if (status.proof?.releaseCommit !== options.releaseCommit || status.proof?.imageDigest !== options.imageDigest)
      throw new Error("revocation_activation_conflict");
    if (!floor) throw new Error("revocation_floor_missing");
    const minimumCommit = floor.metadata.annotations["chase-sets.com/revocation-minimum-commit"];
    assertCompatible(options.releaseCommit, minimumCommit, run);
    const imageDigests = JSON.parse(floor.metadata.annotations["chase-sets.com/revocation-image-digests"]);
    // An earlier command may have committed and lost its reply while frozen.
    installFloor(admissionResources({ ...options, minimumCommit, imageDigests, frozen: false }), run);
    writeJson(options.out, { replay: true, proof: status.proof });
    return "replayed";
  }
  const minimumCommit =
    floor?.metadata.annotations["chase-sets.com/revocation-minimum-commit"] ?? options.releaseCommit;
  assertCompatible(options.releaseCommit, minimumCommit, run);
  const imageDigests = floor ? JSON.parse(floor.metadata.annotations["chase-sets.com/revocation-image-digests"]) : [];
  imageDigests.push(options.imageDigest);
  const readPods = () => JSON.parse(run("kubectl", podListArgs(options.namespace)));
  const support = new Map();
  const initial = readPods();
  // Only the TypeScript command turns revocations on, so nothing is fenced where an API pod comes without it.
  if (initial.items.some((pod) => answeringContainer(pod)?.name === nativeApi))
    throw new Error("revocation_activation_command_missing");
  for (const pod of initial.items) {
    const container = answeringContainer(pod);
    if (!container) continue;
    const output = lastJsonObject(
      run("kubectl", [
        "exec",
        "-n",
        options.namespace,
        pod.metadata.name,
        "-c",
        container.name,
        "--",
        ...(nativeRoles.has(container.name) ? nativeRevocationCommand : [...podPnpmExec, activationCommand]),
        "--support",
      ]),
    );
    support.set(pod.metadata.uid, output?.supportVersion);
  }
  captureServingSet({ ...options, pods: initial, support, fenceId: "preflight" });
  const installed = installFloor(admissionResources({ ...options, minimumCommit, imageDigests, frozen: true }), run);
  const fenceId = `${installed.metadata.uid}:${installed.metadata.resourceVersion}`;
  const capture = () => {
    const current = readFloor(options.namespace, run);
    if (`${current?.metadata.uid}:${current?.metadata.resourceVersion}` !== fenceId)
      throw new Error("revocation_membership_changed");
    return captureServingSet({ ...options, pods: readPods(), support, fenceId });
  };
  const proof = capture();
  const api = proof.replicas.find((replica) => replica.role === "platform-api");
  // The admission fence remains installed on any uncertain command outcome.
  // Removing it after a lost commit reply would allow a pre-support rollback.
  const child = spawn(
    "kubectl",
    ["exec", "-i", "-n", options.namespace, api.id, "-c", "platform-api", "--", ...podPnpmExec, activationCommand],
    { stdio: ["pipe", "pipe", "pipe"], timeout: 60_000 },
  );
  const exited = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve(code));
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr = `${stderr}${chunk}`.slice(-4096);
  });
  let receipt;
  child.stdin.write(`${JSON.stringify(proof)}\n`);
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      if (Buffer.byteLength(line, "utf8") > 64 * 1024) throw new Error("revocation_command_protocol_invalid");
      const message = JSON.parse(line);
      if (message.state === "revalidate") child.stdin.write(`${JSON.stringify(capture())}\n`);
      else if (message.state === "activated") receipt = message;
      else throw new Error("revocation_command_protocol_invalid");
    }
    const code = await exited;
    if (code !== 0 || !receipt || receipt.proofDigest !== proofDigest(proof)) {
      const error = new Error((code !== 0 && lastRefusalLine(stderr)) || "revocation_activation_unconfirmed");
      const diagnostic = lastDiagnosticLine(stderr);
      if (diagnostic) error.diagnostic = diagnostic;
      throw error;
    }
  } catch (error) {
    child.stdin.end();
    if (child.exitCode === null) child.kill();
    await exited;
    // This read takes Identity's activation lock. A missing response is never
    // treated as a dormant release or permission to remove the floor.
    releaseUnactivatedFence(options.namespace, run);
    throw error;
  } finally {
    child.stdin.end();
    if (child.exitCode === null) child.kill();
    await exited;
  }
  installFloor(admissionResources({ ...options, minimumCommit, imageDigests, frozen: false }), run);
  writeJson(options.out, { proof, receipt });
  return "activated";
}

function runtimeLogLines(text) {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

export function summarizeRuntimeLog(text, tail = logWindow.tail) {
  return summarizeRuntimeLogLines(runtimeLogLines(text), tail);
}

// A worker without Node writes its job lines as text: the time, the level, the words and `name=value` fields.
const nativeLinePattern = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3})\d*Z +(INFO|WARN|ERROR) (.*)$/;
const nativeRecoveryType = `type="${recoveryRunner}" runtime="native" `;
const nativeRunnerFailure = `type="platform-worker.runner.failed" runnerGroup="native-jobs" runner="${recoveryRunner}" `;

/** The recovery job's text line as the TypeScript worker's JSON line has it, or null for any other line. */
function nativeRecoveryEntry(line) {
  const [, time, level, said] = nativeLinePattern.exec(line) ?? [];
  if (!said) return null;
  const entry = { timestamp: `${time}Z`, level: level.toLowerCase() };
  if (said.startsWith(`Platform worker runner failed. ${nativeRunnerFailure}`))
    return { ...entry, type: "platform-worker.runner.failed", runner: recoveryRunner };
  if (said.startsWith("Native scheduled job item failed; ") && said.includes(` ${nativeRecoveryType}`))
    return { ...entry, type: recoveryRunner, runtime: "native" };
  const pass = `Native scheduled job completed. ${nativeRecoveryType}`;
  const counts = said.startsWith(pass) ? /^due=\d+ ran=(\d+) /.exec(said.slice(pass.length)) : null;
  return counts ? { ...entry, type: recoveryRunner, runtime: "native", ran: Number(counts[1]) } : null;
}

function summarizeRuntimeLogLines(lines, tail) {
  const recovery = { completed: 0, failed: 0, firstAt: null, lastAt: null };
  const cycles = [];
  let nativePasses = 0;
  let unparsed = 0;
  let errors = 0;
  let revocationErrors = 0;
  for (const line of lines) {
    let entry = null;
    try {
      entry = JSON.parse(line);
    } catch {
      // What this is not either is counted below; raw lines are never retained.
      entry = nativeRecoveryEntry(line);
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      unparsed += 1;
      continue;
    }
    if (entry.level === "error") {
      errors += 1;
      if (line.includes("revocation")) revocationErrors += 1;
    }
    if (entry.type === recoveryRunner && entry.runtime === "native" && Number.isInteger(entry.ran)) {
      nativePasses += 1;
      if (entry.ran > 0) cycles.push({ outcome: "completed", at: entry.timestamp });
    } else if (entry.type === "worker.runner.completed" && entry.runnerName === recoveryRunner)
      cycles.push({ outcome: "completed", at: entry.timestamp, isRunners: true });
    else if (entry.type === "platform-worker.runner.failed" && entry.runner === recoveryRunner)
      cycles.push({ outcome: "failed", at: entry.timestamp });
  }
  for (const { outcome, at, isRunners } of cycles) {
    // One container runs the job in one way. Where the native host runs it, the worker's loop may report the
    // same pass once more.
    if (isRunners && nativePasses > 0) continue;
    recovery[outcome] += 1;
    if (instantPattern.test(at ?? "")) {
      if (!recovery.firstAt || at < recovery.firstAt) recovery.firstAt = at;
      if (!recovery.lastAt || at > recovery.lastAt) recovery.lastAt = at;
    }
  }
  return { lines: lines.length, truncated: lines.length >= tail, unparsed, errors, revocationErrors, recovery };
}

function containsLogTail(lines, tail) {
  return lines.some(
    (line, index) =>
      index + tail.length <= lines.length &&
      line === tail[0] &&
      tail.every((entry, offset) => entry === lines[index + offset]),
  );
}

function runtimeLogs(namespace, run) {
  const pods = JSON.parse(run("kubectl", podListArgs(namespace)));
  // The native hosts write plain text. Of it only the recovery job's lines are read; the rest counts as unparsed,
  // and its errors are not told apart.
  const members = (pods.items ?? []).flatMap((pod) => {
    const container = answeringContainer(pod);
    return container ? [{ pod: String(pod.metadata?.name ?? ""), role: container.name }] : [];
  });
  const observed = members.slice(0, logWindow.maxPods).map((member) => {
    if (!/^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/.test(member.pod))
      return { ...member, pod: null, read: "unknown", code: "revocation_status_pod_invalid" };
    const read = (tail) =>
      runtimeLogLines(
        run("kubectl", [
          "logs",
          "-n",
          namespace,
          member.pod,
          "-c",
          member.role,
          `--since=${logWindow.since}`,
          `--tail=${tail}`,
        ]),
      );
    let lines;
    let summary;
    try {
      lines = read(logWindow.tail);
      summary = summarizeRuntimeLogLines(lines, logWindow.tail);
    } catch (error) {
      return { ...member, read: "unknown", code: refusalCode(error) };
    }
    if (summary.truncated) {
      try {
        const overflow = read(logWindow.overflowTail);
        if (!containsLogTail(overflow, lines))
          return { ...member, read: "observed", ...summary, overflowCode: "revocation_status_log_window_changed" };
        summary = summarizeRuntimeLogLines(overflow, logWindow.overflowTail);
      } catch {
        return { ...member, read: "observed", ...summary, overflowCode: "revocation_status_log_overflow_failed" };
      }
    }
    return { ...member, read: "observed", ...summary };
  });
  return {
    since: logWindow.since,
    tail: logWindow.tail,
    overflowTail: logWindow.overflowTail,
    complete:
      members.length > 0 &&
      members.length <= logWindow.maxPods &&
      observed.every((pod) => pod.read === "observed" && !pod.truncated),
    pods: observed,
  };
}

function floorStatus(namespace, run) {
  const floor = readFloor(namespace, run);
  if (!floor) return { state: "absent" };
  const annotations = floor.metadata?.annotations ?? {};
  let imageDigests;
  try {
    imageDigests = JSON.parse(annotations["chase-sets.com/revocation-image-digests"]);
  } catch {
    imageDigests = null;
  }
  const minimumCommit = annotations["chase-sets.com/revocation-minimum-commit"];
  if (
    !sha.test(minimumCommit ?? "") ||
    !Array.isArray(imageDigests) ||
    imageDigests.some((digest) => !digestPattern.test(digest))
  )
    return { state: "invalid" };
  return {
    state: "present",
    minimumCommit,
    imageDigests,
    frozen: floor.spec?.validations?.[0]?.expression === "false",
  };
}

function identityStatus(namespace, run) {
  const { state, proof, activation, nonterminal } = activationStatus(namespace, run);
  const validActivation =
    typeof activation?.eventId === "string" &&
    activation.eventId.length <= 128 &&
    Number.isSafeInteger(activation.streamVersion) &&
    instantPattern.test(activation.recordedAt ?? "") &&
    /^[a-f0-9]{64}$/.test(activation.proofDigest ?? "");
  const validNonterminal =
    Number.isSafeInteger(nonterminal?.count) &&
    nonterminal.count >= 0 &&
    (nonterminal.oldestAgeMs === null || Number.isFinite(nonterminal.oldestAgeMs)) &&
    [null, "admission", "activation", "unknown"].includes(nonterminal.oldestSource);
  return {
    state,
    proof: proof ?? null,
    activation: validActivation
      ? {
          eventId: activation.eventId,
          streamVersion: activation.streamVersion,
          recordedAt: activation.recordedAt,
          proofDigest: activation.proofDigest,
        }
      : null,
    // An older serving release reports state without the read-only summary.
    nonterminal: validNonterminal
      ? { count: nonterminal.count, oldestAgeMs: nonterminal.oldestAgeMs, oldestSource: nonterminal.oldestSource }
      : null,
  };
}

/**
 * The post-command record a deploy job retains. A failed Identity read during
 * prepare cannot be replaced by a later observation.
 */
function captureStatus(
  {
    environment,
    namespace,
    command,
    outcome,
    refusal,
    evidenceId,
    releaseCommit,
    imageDigest,
    failure,
    decisionIdentity,
  },
  { run, now },
) {
  const section = (read) => {
    try {
      return read();
    } catch (error) {
      return { state: "unknown", code: refusalCode(error) };
    }
  };
  const status = {
    schemaVersion: "agent-grant-revocation-status/v1",
    environment,
    namespace,
    evidenceId,
    releaseCommit,
    imageDigest,
    command,
    result: refusal ? "refused" : outcome,
    refusal,
    capturedAt: now().toISOString(),
    floor: section(() => floorStatus(namespace, run)),
    identity: decisionIdentity ?? section(() => identityStatus(namespace, run)),
    logs: section(() => runtimeLogs(namespace, run)),
  };
  status.diagnostic = refusal
    ? diagnosticRecord({
        options: { evidenceId, environment, releaseCommit, imageDigest },
        refusal,
        failure,
        identityState: status.identity?.state,
      })
    : null;
  return status;
}

export async function main(
  args = process.argv.slice(2),
  { run = runCommand, spawn = spawnCommand, now = () => new Date() } = {},
) {
  const [action, ...flags] = args;
  if (flags.length % 2 || !["prepare", "activate", "check-rollback", SESSION_GENERATION_FLOOR_ACTION].includes(action))
    throw new Error("revocation_activation_arguments_invalid");
  const allowed = new Set(
    action === "check-rollback"
      ? ["--namespace", "--commit"]
      : action === SESSION_GENERATION_FLOOR_ACTION
        ? ["--environment", "--namespace", "--release-commit", "--image-digest", "--out"]
        : [
            "--environment",
            "--namespace",
            "--release-commit",
            "--image-digest",
            "--status-out",
            ...(action === "activate" ? ["--out"] : []),
          ],
  );
  const keys = flags.filter((_, index) => index % 2 === 0);
  if (keys.some((key) => !allowed.has(key)) || new Set(keys).size !== keys.length || keys.length !== allowed.size)
    throw new Error("revocation_activation_arguments_invalid");
  const values = Object.fromEntries(
    Array.from({ length: flags.length / 2 }, (_, index) => [flags[index * 2], flags[index * 2 + 1]]),
  );
  const namespace = values["--namespace"];
  if (!/^[a-z0-9-]{1,63}$/.test(namespace ?? "")) throw new Error("revocation_namespace_invalid");
  if (action === "check-rollback") {
    checkRollback(namespace, values["--commit"], run);
    return;
  }
  const options = {
    environment: values["--environment"],
    namespace,
    releaseCommit: values["--release-commit"],
    imageDigest: values["--image-digest"],
    evidenceId: `${process.env.GITHUB_RUN_ID}/${process.env.GITHUB_RUN_ATTEMPT}`,
    out: values["--out"],
  };
  if (!environments.includes(options.environment)) throw new Error("revocation_environment_invalid");
  if (!sha.test(options.releaseCommit) || !digestPattern.test(options.imageDigest))
    throw new Error("revocation_release_identity_invalid");
  if (action === SESSION_GENERATION_FLOOR_ACTION) {
    if (!options.out || !/^\d+\/\d+$/.test(options.evidenceId))
      throw new Error("revocation_activation_arguments_invalid");
    writeJson(options.out, captureSessionGenerationFloor(options, { run, now: now() }));
    return;
  }
  if (!values["--status-out"] || (action === "activate" && (!options.out || !/^\d+\/\d+$/.test(options.evidenceId))))
    throw new Error("revocation_activation_arguments_invalid");
  let failure;
  let outcome;
  let decisionIdentity;
  try {
    if (action === "prepare") {
      decisionIdentity = prepare(options, run);
      outcome = "prepared";
    } else {
      outcome = await activate(options, { run, spawn });
    }
  } catch (error) {
    failure = error;
  }
  const refusal = failure === undefined ? null : refusalCode(failure);
  let status;
  try {
    status = captureStatus({ ...options, command: action, outcome, refusal, failure, decisionIdentity }, { run, now });
    writeJson(values["--status-out"], status);
  } catch {
    // A refusal keeps its own code; a success without its record is not a success.
    if (!refusal) throw new Error("revocation_status_unwritten");
  }
  if (refusal)
    process.stdout.write(
      `${JSON.stringify(status?.diagnostic ?? diagnosticRecord({ options, refusal, failure, identityState: "unknown" }))}\n`,
    );
  if (failure !== undefined) throw failure;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((error) => {
    process.stderr.write(`${refusalCode(error)}\n`);
    process.exitCode = 1;
  });
