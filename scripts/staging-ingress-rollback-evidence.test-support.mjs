export function stagingIngressTransitionFixture() {
  const commit = "a".repeat(40);
  const oldDigest = "b".repeat(64);
  const newDigest = "c".repeat(64);
  const oldPayload = "d".repeat(64);
  const newPayload = "e".repeat(64);
  const context = "do-nyc3-chase-sets-staging";
  const applyId = "staging-ingress-200-1";
  const clusterUID = "018fb168-1dce-43ae-a520-027ee8f4b28e";
  const binding = { runId: "200", runAttempt: "1", commit, context, clusterUID };
  const beforeHistory = [
    { revision: 14, chart: "ingress-nginx-4.11.3", app_version: "1.11.3", status: "deployed", rollbackTo: null },
  ];
  const afterHistory = [
    { ...beforeHistory[0], status: "superseded" },
    { revision: 15, chart: "ingress-nginx-4.15.1", app_version: "1.15.1", status: "deployed", rollbackTo: null },
  ];
  const pod = (uid, image) => ({
    uid,
    pod: `pod-${uid}`,
    ready: true,
    image: `controller:${image}`,
    imageID: `containerd://sha256:${image.repeat(64)}`,
  });
  const beforePod = {
    deploymentUID: "deployment",
    replicaSetUID: "rs-old",
    revision: 30,
    templateHash: "old",
    replicas: 1,
    applyId: null,
    declaredImage: "controller:a",
    manifestComparableDigest: oldDigest,
    rolloutPolicy: {
      type: "RollingUpdate",
      rollingUpdate: { maxSurge: "25%", maxUnavailable: "25%" },
      paused: false,
      minReadySeconds: 0,
      progressDeadlineSeconds: 600,
      revisionHistoryLimit: 10,
    },
    pods: [pod("old-uid", "a")],
  };
  const afterPod = {
    ...beforePod,
    replicaSetUID: "rs-new",
    revision: 31,
    templateHash: "new",
    applyId,
    declaredImage: "controller:b",
    manifestComparableDigest: newDigest,
    pods: [pod("new-uid", "b")],
  };
  const service = {
    uid: "service-uid",
    clusterIP: "10.0.0.1",
    loadBalancerIPv4: "192.0.2.10",
    routing: {
      clusterIPs: ["10.0.0.1"],
      publishNotReadyAddresses: false,
      ports: [
        { name: "http", port: 80, protocol: "TCP", targetPort: 8080, nodePort: 31080 },
        { name: "https", port: 443, protocol: "TCP", targetPort: "https", nodePort: 31443 },
      ],
    },
  };
  const artifacts = {
    evidence: {
      schemaVersion: "staging-cluster-addons-evidence/v1",
      mode: "apply",
      preflightOnly: false,
      ingressNginxOnly: true,
      kubeSystemUID: clusterUID,
      repository: "chase-sets/chase-sets",
      workflowRef: "chase-sets/chase-sets/.github/workflows/platform-staging-cluster-addons.yml@refs/heads/main",
      job: "apply-staging-cluster-addons",
      ...binding,
      kubernetesContext: context,
      releaseRef: commit,
      releaseCommit: commit,
      checkedOutSha: commit,
      tokenPresenceCount: 1,
      plannerStep: { id: "apply", outcome: "success" },
    },
    baseline: { revision: 14, digest: oldDigest, payloadDigest: oldPayload },
    beforeHistory,
    afterHistory,
    transition: { result: "applied", applyId, attempt: 15, revision: 15 },
    success: {
      result: "new-rollout",
      reason: "helm-template-changed-and-matched",
      attemptedTemplate: { revision: 15, digest: newDigest, payloadDigest: newPayload },
    },
    beforePod,
    afterPod,
    beforeService: service,
    afterService: { ...service },
  };
  const current = structuredClone({
    context,
    clusterUID,
    history: afterHistory,
    controller: afterPod,
    service,
    baselineManifestDigest: oldDigest,
    baselinePayloadDigest: oldPayload,
    currentManifestDigest: newDigest,
    currentPayloadDigest: newPayload,
  });
  const restored = structuredClone({
    context,
    clusterUID,
    history: [
      ...afterHistory.slice(0, -1),
      { ...afterHistory[1], status: "superseded" },
      { ...beforeHistory[0], revision: 16, rollbackTo: 14 },
    ],
    controller: { ...beforePod, revision: 32, pods: [pod("restored-uid", "a")] },
    service,
    currentManifestDigest: oldDigest,
    currentPayloadDigest: oldPayload,
  });
  return { binding, artifacts, current, restored };
}
