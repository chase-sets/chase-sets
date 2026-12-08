import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { discoverySuggestionRehearsalPod } from "./discovery-suggestion-rehearsal-pod.mjs";

const repository = "registry.digitalocean.com/test/chase-sets-corten-discovery-api";
const options = {
  image: `${repository}@sha256:${"a".repeat(64)}`,
  manifestDigest: `sha256:${"b".repeat(64)}`,
  caSha256: "c".repeat(64),
  readerSecretName: "discovery-suggestion-reader-0123456789abcdef",
};
const component = "discovery-suggestion-corten";
const secretKey = "DISCOVERY_SUGGESTION_DATABASE_URL";
const receipt = {
  podName: "discovery-suggestion-proof-zzzzz",
  podUID: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
  imageID: `${repository}@${options.manifestDigest}`,
  containerID: `containerd://${"d".repeat(64)}`,
  restartCount: 0,
  readerSecretName: options.readerSecretName,
  readerSecretKey: secretKey,
};

function fixture() {
  return {
    items: [
      {
        metadata: {
          namespace: "chase-sets-platform",
          name: receipt.podName,
          uid: receipt.podUID,
          labels: {
            "app.kubernetes.io/instance": "discovery-suggestion-proof",
            "app.kubernetes.io/component": component,
          },
          annotations: { "chase-sets.com/managed-postgres-ca-sha256": options.caSha256 },
        },
        spec: {
          containers: [
            {
              name: component,
              image: options.image,
              env: [
                {
                  name: secretKey,
                  valueFrom: { secretKeyRef: { name: options.readerSecretName, key: secretKey } },
                },
                { name: "DO_NOT_EMIT", value: "synthetic-do-not-echo" },
              ],
            },
          ],
        },
        status: {
          phase: "Running",
          conditions: [{ type: "Ready", status: "True" }],
          containerStatuses: [
            {
              name: component,
              ready: true,
              imageID: receipt.imageID,
              containerID: receipt.containerID,
              restartCount: 0,
              state: { running: { startedAt: "2026-11-29T12:00:00Z" } },
            },
          ],
        },
      },
    ],
  };
}

describe("Discovery rehearsal pod readback", () => {
  it("separately binds the requested image and resolved platform manifest, emitting only the receipt", () => {
    const pods = fixture();
    expect(discoverySuggestionRehearsalPod(pods, options)).toEqual(receipt);
    pods.items[0].status.containerStatuses[0].imageID = `docker-pullable://${receipt.imageID}`;
    expect(discoverySuggestionRehearsalPod(pods, options).imageID).toBe(`docker-pullable://${receipt.imageID}`);
  });

  it("exposes a same-UID restart to the before/after comparison", () => {
    const pods = fixture();
    const before = discoverySuggestionRehearsalPod(pods, options);
    const status = pods.items[0].status.containerStatuses[0];
    status.containerID = `containerd://${"e".repeat(64)}`;
    status.restartCount = 1;
    const after = discoverySuggestionRehearsalPod(pods, options);
    expect(after.podUID).toBe(before.podUID);
    expect(after).toEqual({ ...before, containerID: status.containerID, restartCount: 1 });
    expect(after).not.toEqual(before);
  });

  it("refuses an overlapping rollout instead of filtering out a pod on the wrong image", () => {
    const pods = fixture();
    const old = fixture().items[0];
    old.metadata.deletionTimestamp = "2026-11-29T12:00:00Z";
    old.spec.containers[0].image = `${repository}@sha256:${"f".repeat(64)}`;
    pods.items.push(old);
    expect(() => discoverySuggestionRehearsalPod(pods, options)).toThrow("exactly one selected rehearsal pod");
  });

  it.each([
    ["another revision", { name: "discovery-suggestion-reader-fedcba9876543210" }],
    ["another name", { name: "unrelated-reader-0123456789abcdef" }],
    ["the wrong key", { key: "OTHER_DATABASE_URL" }],
    ["an optional reference", { optional: true }],
  ])("refuses a pod that points at %s", (_, changes) => {
    const pods = fixture();
    Object.assign(pods.items[0].spec.containers[0].env[0].valueFrom.secretKeyRef, changes);
    expect(() => discoverySuggestionRehearsalPod(pods, options)).toThrow("does not match the approved reader Secret");
  });

  it.each([undefined, "discovery-suggestion-reader"])("refuses an unversioned approval: %s", (readerSecretName) => {
    expect(() => discoverySuggestionRehearsalPod(fixture(), { ...options, readerSecretName })).toThrow(
      "revision-specific",
    );
  });

  it.each([
    ["wrong namespace", (pod) => (pod.metadata.namespace = "other")],
    ["wrong release", (pod) => (pod.metadata.labels["app.kubernetes.io/instance"] = "platform")],
    ["wrong CA", (pod) => (pod.metadata.annotations["chase-sets.com/managed-postgres-ca-sha256"] = "bad")],
    ["pod not ready", (pod) => (pod.status.conditions[0].status = "False")],
    ["container not running", (pod) => (pod.status.containerStatuses[0].state = { waiting: {} })],
    ["release index in place of platform manifest", (pod) => (pod.status.containerStatuses[0].imageID = options.image)],
    [
      "different repository with the same digest",
      (pod) => (pod.status.containerStatuses[0].imageID = `different.example/name@${options.manifestDigest}`),
    ],
    ["missing restart count", (pod) => delete pod.status.containerStatuses[0].restartCount],
  ])("refuses %s", (_, change) => {
    const pods = fixture();
    change(pods.items[0]);
    expect(() => discoverySuggestionRehearsalPod(pods, options)).toThrow("does not match the approved running image");
  });

  it("accepts pod JSON on stdin and never echoes rejected input", () => {
    const script = fileURLToPath(new URL("./discovery-suggestion-rehearsal-pod.mjs", import.meta.url));
    const args = [
      script,
      "--image",
      options.image,
      "--platform-manifest-digest",
      options.manifestDigest,
      "--ca-sha256",
      options.caSha256,
      "--reader-secret-name",
      options.readerSecretName,
    ];
    const run = (input) => spawnSync(process.execPath, args, { input, encoding: "utf8" });
    const good = run(JSON.stringify(fixture()));
    expect(good.status).toBe(0);
    expect(JSON.parse(good.stdout)).toEqual(receipt);
    const bad = run("synthetic-do-not-echo");
    expect(bad.status).toBe(1);
    expect(bad.stdout).toBe("");
    expect(bad.stderr).not.toContain("synthetic-do-not-echo");
  });
});
