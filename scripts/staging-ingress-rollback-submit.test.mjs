import assert from "node:assert/strict";
import { test } from "vitest";
import { stagingIngressRollbackSubmitter } from "./staging-ingress-rollback-submit.mjs";

const binding = {
  context: "do-nyc3-chase-sets-staging",
  clusterUID: "018fb168-1dce-43ae-a520-027ee8f4b28e",
  applyId: "staging-ingress-200-1",
};
const testUid = "018fb168-1dce-43ae-a520-027ee8f4b28f";

function plan() {
  return {
    tool: "helm",
    attempt: { clusterUID: binding.clusterUID, applyId: binding.applyId },
    args: [
      "rollback",
      "ingress-nginx",
      "14",
      "--namespace",
      "ingress-nginx",
      "--kube-context",
      binding.context,
      "--wait",
      "--timeout",
      "5m",
    ],
  };
}

function fixture({
  mutateReceipt,
  clusterReads = [binding.clusterUID, binding.clusterUID],
  helmFails = false,
  lostCreate = false,
} = {}) {
  const calls = [];
  const consumed = new Set();
  let readCount = 0;
  const run = async (tool, args, input) => {
    calls.push({ tool, args, input });
    if (tool === "helm") {
      if (helmFails) throw new Error("uncertain Helm exit");
      return "";
    }
    if (args[0] === "get") {
      const uid = clusterReads[Math.min(readCount++, clusterReads.length - 1)];
      return JSON.stringify({
        apiVersion: "v1",
        kind: "Namespace",
        metadata: { name: "kube-system", uid },
        status: { phase: "Active" },
      });
    }
    assert.equal(args[0], "create");
    const record = JSON.parse(input);
    const key = record.metadata.name;
    if (consumed.has(key)) throw new Error("AlreadyExists");
    consumed.add(key);
    if (lostCreate) throw new Error("write occurred but reply was lost");
    record.metadata.uid = testUid;
    record.metadata.resourceVersion = "431";
    if (mutateReceipt) mutateReceipt(record);
    return JSON.stringify(record);
  };
  return { run, calls };
}

function effects(calls) {
  return calls.map(({ tool, args }) => (tool === "helm" ? "helm" : args[0]));
}

test("simultaneous submissions run Helm only for the winner of the create", async () => {
  const { run, calls } = fixture();
  const first = stagingIngressRollbackSubmitter({ ...binding, run });
  const second = stagingIngressRollbackSubmitter({ ...binding, run });
  assert.deepEqual((await Promise.all([first(plan()), second(plan())])).sort(), [
    "acknowledged",
    "reservation-not-acknowledged",
  ]);
  assert.equal(effects(calls).filter((effect) => effect === "helm").length, 1);
});

test("verifies cluster, creates an immutable exact reservation, rechecks cluster, then submits fixed Helm args", async () => {
  const { run, calls } = fixture();
  const submit = stagingIngressRollbackSubmitter({ ...binding, run });
  assert.equal(await submit(plan()), "acknowledged");
  const suffix = ["--context", binding.context, "--request-timeout=15s", "-o", "json"];
  const scopeCheck = { tool: "kubectl", args: ["get", "namespace", "kube-system", ...suffix], input: undefined };
  assert.deepEqual(calls, [
    scopeCheck,
    {
      tool: "kubectl",
      args: ["create", "--namespace", "ingress-nginx", "-f", "-", ...suffix],
      input: JSON.stringify({
        apiVersion: "v1",
        kind: "ConfigMap",
        metadata: { name: "ingress-restore-200-1", namespace: "ingress-nginx" },
        immutable: true,
        data: {
          schema: "chase-sets/staging-ingress-restore-attempt/v1",
          applyId: binding.applyId,
          clusterUID: binding.clusterUID,
          release: "ingress-nginx",
          targetRevision: "14",
        },
      }),
    },
    scopeCheck,
    { tool: "helm", args: plan().args, input: undefined },
  ]);
  const laterProcess = stagingIngressRollbackSubmitter({ ...binding, run });
  assert.equal(await laterProcess(plan()), "reservation-not-acknowledged");
  assert.deepEqual(effects(calls), ["get", "create", "get", "helm", "get", "create"]);
});

for (const [label, edit] of [
  [
    "application release",
    (p) => {
      p.args[1] = "chase-sets-platform";
    },
  ],
  [
    "different namespace",
    (p) => {
      p.args[4] = "default";
    },
  ],
  [
    "lower-case wrong context",
    (p) => {
      p.args[6] = "do-nyc3-production";
    },
  ],
  [
    "duplicate flag",
    (p) => {
      p.args.push("--wait");
    },
  ],
  [
    "invalid revision",
    (p) => {
      p.args[2] = "1\n";
    },
  ],
  [
    "revision too large to recover",
    (p) => {
      p.args[2] = "2147483645";
    },
  ],
  [
    "different apply attempt",
    (p) => {
      p.attempt.applyId = "staging-ingress-200-2";
    },
  ],
  [
    "different cluster",
    (p) => {
      p.attempt.clusterUID = testUid;
    },
  ],
])
  test(`refuses ${label} before interacting with the cluster`, async () => {
    const { run, calls } = fixture();
    const candidate = plan();
    edit(candidate);
    assert.equal(await stagingIngressRollbackSubmitter({ ...binding, run })(candidate), "refused-before-reservation");
    assert.deepEqual(calls, []);
  });

for (const [label, override] of [
  ["production", { context: "do-nyc3-chase-sets-staging-production" }],
  ["invalid run identity", { applyId: "staging-ingress-../../200-1" }],
  ["cluster array", { clusterUID: [binding.clusterUID] }],
])
  test(`rejects ${label} at construction`, () => {
    assert.throws(() => stagingIngressRollbackSubmitter({ ...binding, ...override }), {
      message: "staging-ingress-submitter-scope-invalid",
    });
  });

for (const [label, mutateReceipt] of [
  [
    "wrong immutable flag",
    (r) => {
      r.immutable = false;
    },
  ],
  [
    "different revision",
    (r) => {
      r.data.targetRevision = "13";
    },
  ],
  [
    "missing version",
    (r) => {
      delete r.metadata.resourceVersion;
    },
  ],
  [
    "coerced uid",
    (r) => {
      r.metadata.uid = [r.metadata.uid];
    },
  ],
  [
    "terminating",
    (r) => {
      r.metadata.deletionTimestamp = "2026-12-04T00:00:00Z";
    },
  ],
])
  test(`refuses to submit with ${label} receipt`, async () => {
    const { run, calls } = fixture({ mutateReceipt });
    assert.equal(await stagingIngressRollbackSubmitter({ ...binding, run })(plan()), "reservation-not-acknowledged");
    assert.deepEqual(effects(calls), ["get", "create"]);
  });

test("a lost creation reply cannot authorize a launch even on a later invocation", async () => {
  const { run, calls } = fixture({ lostCreate: true });
  for (let i = 0; i < 2; i++) {
    assert.equal(await stagingIngressRollbackSubmitter({ ...binding, run })(plan()), "reservation-not-acknowledged");
  }
  assert.deepEqual(effects(calls), ["get", "create", "get", "create"]);
});

test("an unknown Helm result leaves the reservation consumed across invocations", async () => {
  const { run, calls } = fixture({ helmFails: true });
  assert.equal(await stagingIngressRollbackSubmitter({ ...binding, run })(plan()), "reserved-outcome-unconfirmed");
  assert.equal(await stagingIngressRollbackSubmitter({ ...binding, run })(plan()), "reservation-not-acknowledged");
  assert.deepEqual(effects(calls), ["get", "create", "get", "helm", "get", "create"]);
});

test("wrong initial cluster refuses before reservation; changed cluster after reserve refuses before Helm", async () => {
  const wrong = fixture({ clusterReads: [testUid] });
  assert.equal(
    await stagingIngressRollbackSubmitter({ ...binding, run: wrong.run })(plan()),
    "refused-before-reservation",
  );
  assert.deepEqual(effects(wrong.calls), ["get"]);
  const changed = fixture({ clusterReads: [binding.clusterUID, testUid] });
  assert.equal(
    await stagingIngressRollbackSubmitter({ ...binding, run: changed.run })(plan()),
    "reserved-outcome-unconfirmed",
  );
  assert.deepEqual(effects(changed.calls), ["get", "create", "get"]);
});
