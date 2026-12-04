import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import { test } from "vitest";
import { repoRoot } from "./lib/repo.mjs";
import {
  readStagingIngressFailedReadback,
  readStagingIngressUpgradeEvidence,
} from "./staging-ingress-rollback-artifact.mjs";
import { executeStagingIngressRollback } from "./staging-ingress-rollback.mjs";

const repository = "chase-sets/chase-sets";
const workflow = ".github/workflows/platform-staging-cluster-addons.yml";
const binding = {
  runId: "200",
  runAttempt: "3",
  commit: "a".repeat(40),
  context: "do-nyc3-chase-sets-staging",
  clusterUID: "018fb168-1dce-43ae-a520-027ee8f4b28e",
};
const now = Date.parse("2026-12-04T00:25:00Z");
const expectedQueries = [
  "actions/workflows/platform-staging-cluster-addons.yml",
  "actions/runs/200",
  "actions/runs/200/attempts/3",
  "actions/runs/200/attempts/3/jobs?per_page=100&page=1",
  "actions/runs/200/artifacts?per_page=100&page=1",
  "actions/artifacts/900",
  "actions/artifacts/900/zip",
  "actions/runs/200",
];

function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let localOffset = 0;
  for (const [name, text, method] of entries) {
    const nameBytes = Buffer.from(name);
    const contents = Buffer.from(text);
    const compressed = method === 8 ? deflateRawSync(contents) : contents;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(contents.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    localParts.push(local, nameBytes, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(contents.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(localOffset, 42);
    centralParts.push(central, nameBytes);
    localOffset += local.length + nameBytes.length + compressed.length;
  }
  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(localOffset, 16);
  return Buffer.concat([...localParts, ...centralParts, end]);
}

function fixture({ mutateFiles = (files) => files, mutateEvidence = () => {}, failedReadback = false } = {}) {
  const repos = { id: 1151866225, full_name: repository };
  const run = {
    id: 200,
    run_attempt: 3,
    workflow_id: 392845408,
    path: workflow,
    status: "completed",
    conclusion: "success",
    head_branch: "main",
    head_sha: binding.commit,
    event: "workflow_dispatch",
    repository: repos,
    head_repository: repos,
  };
  const stepNames = [
    "Capture Helm releases before apply",
    "Apply staging cluster add-ons",
    "Capture Helm releases after apply",
    "Write staging cluster add-on evidence",
    "Scan evidence for the DigitalOcean token",
    "Upload staging cluster add-on evidence",
  ];
  const job = {
    id: 400,
    run_id: 200,
    run_attempt: 3,
    head_sha: binding.commit,
    name: "Apply Staging Cluster Add-ons",
    status: "completed",
    conclusion: "success",
    steps: stepNames.map((name, n) => ({
      name,
      number: 10 + n,
      status: "completed",
      conclusion: "success",
      started_at: "2026-12-04T00:10:01Z",
      completed_at: "2026-12-04T00:10:03Z",
    })),
  };
  const evidence = {
    schemaVersion: "staging-cluster-addons-evidence/v1",
    repository,
    workflowRef: `${repository}/${workflow}@refs/heads/main`,
    job: "apply-staging-cluster-addons",
    runId: binding.runId,
    runAttempt: binding.runAttempt,
    kubernetesContext: binding.context,
    kubeSystemUID: binding.clusterUID,
    ingressNginxOnly: true,
    mode: "apply",
    preflightOnly: false,
    releaseRef: binding.commit,
    releaseCommit: binding.commit,
    checkedOutSha: binding.commit,
    plannerStep: { id: "apply", outcome: "success" },
  };
  mutateEvidence(evidence);
  const files = [
    ["staging-cluster-addons-evidence.json", evidence],
    ["ingress-nginx-template-before.json", { digest: "b".repeat(64), payloadDigest: "d".repeat(64) }],
    ["ingress-nginx-history-before.json", [{ revision: 14 }]],
    ["ingress-nginx-history-after.json", [{ revision: 15 }]],
    ["ingress-nginx-release-transition.json", { result: "applied" }],
    [
      "ingress-nginx-success-readback.json",
      { result: "new-rollout", attemptedTemplate: { payloadDigest: "e".repeat(64) } },
    ],
    ["ingress-nginx-controller-images-before.json", {}],
    ["ingress-nginx-controller-images.json", {}],
    ["ingress-nginx-load-balancer-before.json", {}],
    ["ingress-nginx-load-balancer-after.json", {}],
  ];
  if (failedReadback) {
    run.conclusion = "failure";
    job.conclusion = "failure";
    job.steps.find(({ name }) => name === "Capture Helm releases after apply").conclusion = "failure";
    files.find(([file]) => file === "ingress-nginx-controller-images.json")[1] = undefined;
    const readback = files.find(([file]) => file === "ingress-nginx-success-readback.json")[1];
    readback.result = "unverified";
    readback.reason = "rollout-evidence-unverified";
    files.push(["ingress-nginx-controller-diagnostics.json", [{ pod: "applied-pod" }]]);
  }
  const bytes = buildZip(
    mutateFiles(files).map(([file, value]) => [file, value === undefined ? "" : JSON.stringify(value), 8]),
  );
  const artifact = {
    id: 900,
    name: "staging-cluster-addons-200-3",
    expired: false,
    size_in_bytes: bytes.length,
    digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    created_at: "2026-12-04T00:10:03Z",
    expires_at: "2027-01-03T00:10:03Z",
    workflow_run: {
      id: 200,
      head_branch: "main",
      head_sha: binding.commit,
      repository_id: repos.id,
      head_repository_id: repos.id,
    },
  };
  const responses = [
    { id: 392845408, path: workflow, state: "active" },
    structuredClone(run),
    structuredClone(run),
    { total_count: 1, jobs: [job] },
    { total_count: 1, artifacts: [artifact] },
    structuredClone(artifact),
    bytes,
    structuredClone(run),
  ];
  const paths = [];
  const ports = {
    now,
    async api(path) {
      assert.equal(path, expectedQueries[paths.length]);
      paths.push(path);
      return responses[paths.length - 1];
    },
    async download(path, size) {
      assert.equal(path, expectedQueries[paths.length]);
      assert.equal(size, bytes.length);
      paths.push(path);
      return responses[paths.length - 1];
    },
  };
  return { paths, responses, ports, artifact, job, files };
}

for (const [failedReadback, reconciled] of [
  [false, false],
  [false, true],
  [true, false],
  [true, true],
]) {
  test(`protected adapter selects only the requested native source verdict (${failedReadback}, ${reconciled})`, async () => {
    const f = fixture({ failedReadback });
    const checksumReached = new Error("fixture stop before any cluster I/O");
    const head = "b".repeat(40);
    await assert.rejects(
      executeStagingIngressRollback(
        {
          GITHUB_ACTIONS: "true",
          GITHUB_REPOSITORY: repository,
          GITHUB_EVENT_NAME: "workflow_dispatch",
          GITHUB_REF: "refs/heads/main",
          GITHUB_WORKFLOW_REF: `${repository}/${workflow}@refs/heads/main`,
          CONFIRM: reconciled ? "restore reconciled staging ingress nginx" : "restore staging ingress nginx",
          INGRESS_RESTORE_MODE: "true",
          INGRESS_NGINX_ONLY: "true",
          PREFLIGHT_ONLY: "false",
          GITHUB_RUN_ID: "300",
          GITHUB_SHA: head,
          RELEASE_REF: head,
          RESTORE_SOURCE_RUN: binding.runId,
          RESTORE_SOURCE_ATTEMPT: binding.runAttempt,
          RESTORE_SOURCE_COMMIT: binding.commit,
          KUBE_CONTEXT: binding.context,
          KUBE_SYSTEM_UID: binding.clusterUID,
        },
        {
          ...f.ports,
          head: () => head,
          isAncestor: () => true,
          root: repoRoot,
          get cluster() {
            throw checksumReached;
          },
        },
      ),
      failedReadback === reconciled
        ? (error) => error === checksumReached
        : { message: "staging-ingress-run-identity-invalid" },
    );
    assert.deepEqual(f.paths, failedReadback === reconciled ? expectedQueries : expectedQueries.slice(0, 3));
  });
}

test("authenticates the exact failed-readback archive without treating it as a successful source", async () => {
  const f = fixture({ failedReadback: true });
  const result = await readStagingIngressFailedReadback(binding, f.ports);
  assert.equal(result.artifacts.afterPod, null);
  assert.equal(result.artifacts.success.result, "unverified");
  assert.deepEqual(result.artifacts.controllerDiagnostics, [{ pod: "applied-pod" }]);
  assert.deepEqual(f.paths, expectedQueries);
  await assert.rejects(
    readStagingIngressUpgradeEvidence(binding, fixture({ failedReadback: true }).ports),
    /staging-ingress-run-identity-invalid/u,
  );
});

test("failed-readback authentication rejects a second failed step", async () => {
  const f = fixture({ failedReadback: true });
  f.job.steps.push({ name: "Other check", status: "completed", conclusion: "failure" });
  await assert.rejects(
    readStagingIngressFailedReadback(binding, f.ports),
    /staging-ingress-not-readback-only-failure/u,
  );
});

test("failed-readback authentication rejects a nonempty controller receipt in the failure archive", async () => {
  const f = fixture({
    failedReadback: true,
    mutateFiles: (files) =>
      files.map(([name, value]) => [name, name === "ingress-nginx-controller-images.json" ? {} : value]),
  });
  await assert.rejects(
    readStagingIngressFailedReadback(binding, f.ports),
    /staging-ingress-failed-controller-not-empty/u,
  );
});

test("accepts a unique exact ZIP from a successful trusted workflow attempt", async () => {
  const f = fixture();
  const result = await readStagingIngressUpgradeEvidence(binding, f.ports);
  assert.deepEqual(result.binding, binding);
  assert.deepEqual(result.native, {
    workflowId: 392845408,
    jobId: 400,
    artifactId: 900,
    archiveDigest: f.artifact.digest,
  });
  assert.deepEqual(result.artifacts.afterHistory, [{ revision: 15 }]);
  assert.deepEqual(f.paths, expectedQueries);
});

for (const [label, change, reason, requests] of [
  [
    "caller-controlled workflow identity",
    (f) => {
      f.responses[0].path = "another.yml";
    },
    "workflow-identity-invalid",
    1,
  ],
  [
    "single-element run id array",
    (f) => {
      f.responses[2].id = [200];
    },
    "run-identity-invalid",
    3,
  ],
  [
    "wrong repo behind the right branch name",
    (f) => {
      f.responses[2].head_repository.id = 2;
    },
    "run-identity-invalid",
    3,
  ],
  [
    "older successful attempt",
    (f) => {
      f.responses[1].run_attempt = 4;
    },
    "run-identity-invalid",
    3,
  ],
  [
    "preflight with a successful upload",
    (f) => {
      f.job.steps[1].conclusion = "skipped";
    },
    "apply-step-incomplete",
    4,
  ],
  [
    "missing upload scan",
    (f) => {
      f.job.steps.splice(4, 1);
    },
    "apply-step-incomplete",
    4,
  ],
  [
    "ambiguous matching job",
    (f) => {
      f.responses[3].jobs.push({ ...f.job, id: 401 });
      f.responses[3].total_count++;
    },
    "apply-job-ambiguous",
    4,
  ],
  [
    "ambiguous matching upload",
    (f) => {
      f.responses[4].artifacts.push({ ...f.artifact, id: 901 });
      f.responses[4].total_count++;
    },
    "artifact-ambiguous",
    5,
  ],
  [
    "upload outside the exact interval",
    (f) => {
      f.artifact.created_at = "2026-12-04T00:10:00Z";
    },
    "artifact-authority-invalid",
    5,
  ],
  [
    "artifact from a different workflow commit",
    (f) => {
      f.artifact.workflow_run.head_sha = "c".repeat(40);
    },
    "artifact-authority-invalid",
    5,
  ],
  [
    "expired listing",
    (f) => {
      f.artifact.expired = true;
    },
    "artifact-authority-invalid",
    5,
  ],
  [
    "artifact with no native checksum",
    (f) => {
      delete f.artifact.digest;
    },
    "artifact-authority-invalid",
    5,
  ],
  [
    "item digest differs from list",
    (f) => {
      f.responses[5].digest = `sha256:${"c".repeat(64)}`;
    },
    "artifact-moved",
    6,
  ],
  [
    "raw ZIP bit flip",
    (f) => {
      f.responses[6][0] ^= 1;
    },
    "archive-digest-mismatch",
    7,
  ],
  [
    "superseding attempt during the download",
    (f) => {
      f.responses[7].run_attempt++;
    },
    "run-superseded",
    8,
  ],
])
  test(`refuses ${label}`, async () => {
    const f = fixture();
    change(f);
    await assert.rejects(readStagingIngressUpgradeEvidence(binding, f.ports), {
      message: `staging-ingress-${reason}`,
    });
    assert.equal(f.paths.length, requests);
  });

for (const [label, config, reason] of [
  [
    "nested evidence replacing the root",
    { mutateFiles: (f) => [[`nested/${f[0][0]}`, f[0][1]], ...f.slice(1)] },
    /entry-missing/u,
  ],
  ["duplicate root entry", { mutateFiles: (f) => [...f, f[0]] }, /duplicate JSON entry/u],
  [
    "old verified source without a predecessor payload digest",
    {
      mutateFiles: (files) =>
        files.map(([name, row]) =>
          name === "ingress-nginx-template-before.json" ? [name, { digest: row.digest }] : [name, row],
        ),
    },
    /helm-payload-evidence-missing/u,
  ],
  [
    "invalid evidence context",
    {
      mutateEvidence: (e) => {
        e.kubernetesContext = "other-staging";
      },
    },
    /identity-invalid/u,
  ],
  [
    "missing source cluster UID",
    {
      mutateEvidence: (e) => {
        delete e.kubeSystemUID;
      },
    },
    /identity-invalid/u,
  ],
  [
    "different source cluster",
    {
      mutateEvidence: (e) => {
        e.kubeSystemUID = "018fb168-1dce-43ae-a520-027ee8f4b28f";
      },
    },
    /identity-invalid/u,
  ],
  [
    "full add-on maintenance",
    {
      mutateEvidence: (e) => {
        e.ingressNginxOnly = false;
      },
    },
    /identity-invalid/u,
  ],
  [
    "archive claims preflight only",
    {
      mutateEvidence: (e) => {
        e.preflightOnly = true;
      },
    },
    /identity-invalid/u,
  ],
])
  test(`refuses a native-checksum-valid archive with ${label}`, async () => {
    const f = fixture(config);
    await assert.rejects(readStagingIngressUpgradeEvidence(binding, f.ports), reason);
    assert.equal(f.paths.length, 7);
  });
