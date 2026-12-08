import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { gunzipSync, gzipSync } from "node:zlib";
import { test } from "vitest";
import { stagingIngressHelmReceipt } from "./staging-ingress-helm-payload.mjs";
import { helmReleaseSecret } from "./staging-ingress-helm-payload.test-support.mjs";

const manifest = (targetPort) => `
kind: Deployment
apiVersion: apps/v1
metadata:
  name: ingress-nginx-controller
  annotations:
    chasesets.com/ingress-apply-id: synthetic-marker
spec:
  template:
    metadata:
      labels: {app: ingress}
    spec:
      containers:
        - {name: controller, image: ingress:synthetic}
---
kind: Service
spec:
  ports: [{port: 80, targetPort: ${targetPort}}]
`;
const wire = (options) => JSON.stringify(helmReleaseSecret(14, manifest(8080), options));
const read = (options) => stagingIngressHelmReceipt(wire(options), 14, "synthetic-marker");

test("a Service-only manifest change preserves the Pod template but changes the rollback payload", () => {
  const first = read();
  const changed = stagingIngressHelmReceipt(JSON.stringify(helmReleaseSecret(14, manifest(8081))), 14);
  assert.equal(first.digest, changed.digest);
  assert.notEqual(first.payloadDigest, changed.payloadDigest);
});

for (const [kind, patch] of [
  ["chart", { chart: { metadata: { name: "ingress-nginx" }, templates: [{ name: "changed" }] } }],
  ["config", { config: { controller: { replicaCount: 2 } } }],
  ["hook manifest", { hooks: [{ name: "admission", events: ["pre-rollback"], manifest: "changed" }] }],
  ["hook policy", { hooks: [{ name: "admission", events: ["post-rollback"], manifest: "hook fixture" }] }],
  ["server-side apply policy", { apply_method: "ssa" }],
]) {
  test(`binds stored ${kind} as well as the manifest`, () => {
    assert.notEqual(read({ patch }).payloadDigest, read().payloadDigest);
  });
}

test("a new revision with the exact payload and recorded hook execution matches the predecessor", () => {
  const first = read({ status: "superseded" });
  const restored = stagingIngressHelmReceipt(
    JSON.stringify(
      helmReleaseSecret(16, manifest(8080), {
        patch: {
          apply_method: "csa",
          hooks: [
            { name: "admission", events: ["pre-rollback"], manifest: "hook fixture", last_run: { phase: "Succeeded" } },
          ],
        },
      }),
    ),
    16,
  );
  assert.equal(restored.payloadDigest, first.payloadDigest);
});

test("wrong revision, source marker and storage status are refused", () => {
  assert.throws(() => stagingIngressHelmReceipt(wire(), 15));
  assert.throws(() => stagingIngressHelmReceipt(wire(), 14, "different-marker"));
  assert.throws(() => read({ status: "failed" }));
  assert.throws(() => read({ patch: { version: 15 } }));
  assert.throws(() =>
    stagingIngressHelmReceipt(wire({ patch: { apply_method: "ssa" } }), 14, undefined, {
      supportsServerSideApply: false,
    }),
  );
});

test("binds release labels without treating storage timestamps as payload", () => {
  const secret = helmReleaseSecret(14, manifest(8080));
  secret.metadata.labels.modifiedAt = "123";
  assert.equal(stagingIngressHelmReceipt(JSON.stringify(secret), 14).payloadDigest, read().payloadDigest);
  secret.metadata.labels["synthetic-label"] = "changed";
  assert.notEqual(stagingIngressHelmReceipt(JSON.stringify(secret), 14).payloadDigest, read().payloadDigest);
});

test("a duplicate manifest key or alternate-case storage field cannot be authenticated", () => {
  for (const key of ["manifest", "Manifest"]) {
    const secret = helmReleaseSecret(14, manifest(8080));
    const compressed = Buffer.from(Buffer.from(secret.data.release, "base64").toString(), "base64");
    const json = gunzipSync(compressed).toString();
    const edited = `${json.slice(0, -1)},${JSON.stringify(key)}:${JSON.stringify(manifest(8081))}}`;
    secret.data.release = Buffer.from(gzipSync(edited).toString("base64")).toString("base64");
    assert.throws(() => stagingIngressHelmReceipt(JSON.stringify(secret), 14));
  }
});

test("CLI emits only the digest receipt or a fixed diagnostic, with no payload values", () => {
  const marker = "private-synthetic-value";
  const fixture = wire({ patch: { config: { extra: marker } } });
  const run = (input) =>
    spawnSync(process.execPath, ["scripts/staging-ingress-helm-payload.mjs", "14"], {
      input,
      encoding: "utf8",
      timeout: 10_000,
    });
  const success = run(fixture);
  assert.equal(success.status, 0, success.stderr);
  assert.deepEqual(Object.keys(JSON.parse(success.stdout)), ["revision", "digest", "payloadDigest"]);
  assert(!success.stdout.includes(marker));
  const failed = run(fixture.replace(/"release":"[^"]+"/u, `"release":"${marker}"`));
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, "");
  assert.equal(failed.stderr.trim(), "Could not verify the exact staging ingress Helm release payload.");
});
