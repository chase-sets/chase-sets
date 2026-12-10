import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import { createBoundDiscoveryReaderSecretPort } from "./discovery-staging-reader-kubernetes.mjs";

const id = "00000000-0000-0000-0000-000000000001";
const namespace = "chase-sets-platform";
const name = "discovery-suggestion-reader-0000000000000001";
const key = "DISCOVERY_SUGGESTION_DATABASE_URL";
const fixtureValue = "synthetic-credential-never-printed-by-adapter";
const env = {
  GITHUB_ACTIONS: "true",
  GITHUB_REPOSITORY: "chase-sets/chase-sets",
  GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_REF: "refs/heads/main",
  GITHUB_REF_PROTECTED: "true",
  GITHUB_RUN_ATTEMPT: "1",
  DEPLOYMENT_ENVIRONMENT: "staging",
  BOUND_DISCOVERY_STAGING_DOKS_ID: id,
  RUNNER_TEMP: tmpdir(),
  KUBECONFIG: join(tmpdir(), "discovery-owner-staging.kubeconfig"),
  PATH: "fixture-path",
  HOME: "fixture-home",
  OTHER_RUNNER_SECRET: "synthetic-out-of-scope",
};
const manifest = {
  apiVersion: "v1",
  kind: "Secret",
  type: "Opaque",
  immutable: true,
  metadata: { namespace, name },
  stringData: { [key]: fixtureValue },
};
const response = {
  apiVersion: "v1",
  kind: "Secret",
  type: "Opaque",
  immutable: true,
  metadata: { namespace, name, uid: id, resourceVersion: "1" },
  data: { [key]: Buffer.from(fixtureValue).toString("base64") },
};

test("sends one namespaced create via stdin and returns only matching Secret metadata", () => {
  let calls = 0;
  const write = createBoundDiscoveryReaderSecretPort(id, name, env, (exe, args, options) => {
    calls++;
    assert.equal(exe, "kubectl");
    assert.deepEqual(args, [
      "--kubeconfig",
      env.KUBECONFIG,
      "--request-timeout=15s",
      "create",
      "--raw",
      `/api/v1/namespaces/${namespace}/secrets`,
      "-f",
      "-",
    ]);
    assert.equal(
      args.some((arg) => arg.includes(fixtureValue)),
      false,
    );
    assert.deepEqual(JSON.parse(options.input), manifest);
    assert.deepEqual(options.stdio, ["pipe", "pipe", "pipe"]);
    assert.deepEqual(options.env, { PATH: env.PATH, HOME: env.HOME });
    assert.equal(options.timeout, 20_000);
    return { status: 0, stdout: JSON.stringify(response), stderr: fixtureValue };
  });
  assert.deepEqual(
    write({ ...manifest, metadata: { ...manifest.metadata, annotations: { ignored: true } }, extra: true }),
    {
      namespace,
      name,
      immutable: true,
      matchesRequest: true,
      uid: id,
      resourceVersion: "1",
    },
  );
  assert.throws(() => write(manifest), { message: "discovery-reader-secret-create-refused" });
  assert.equal(calls, 1);
});

test.each([
  { GITHUB_REF_PROTECTED: "false" },
  { GITHUB_RUN_ATTEMPT: "2" },
  { GITHUB_REF: "refs/heads/topic" },
  { DEPLOYMENT_ENVIRONMENT: "production" },
  { BOUND_DISCOVERY_STAGING_DOKS_ID: "other-cluster" },
  { KUBECONFIG: join(tmpdir(), "another.kubeconfig") },
])("refuses an unbound runner: %j", (modified) => {
  assert.throws(() => createBoundDiscoveryReaderSecretPort(id, name, { ...env, ...modified }, assert.fail), {
    message: "discovery-reader-secret-binding-refused",
  });
});

test.each([
  { immutable: false },
  { metadata: { namespace, name: "discovery-suggestion-reader-0000000000000002" } },
  { metadata: { namespace: "default", name } },
  { stringData: { [key]: fixtureValue, another: "extra" } },
])("refuses a broader Secret shape before invoking kubectl: %j", (modified) => {
  const write = createBoundDiscoveryReaderSecretPort(id, name, env, assert.fail);
  assert.throws(() => write({ ...manifest, ...modified }), { message: "discovery-reader-secret-create-refused" });
});

test.each([
  { status: 1, stderr: fixtureValue },
  { status: null, error: new Error(fixtureValue) },
  { status: 0, stdout: fixtureValue },
  { status: 0, stdout: JSON.stringify({ ...response, immutable: false }) },
  { status: 0, stdout: JSON.stringify({ ...response, data: { [key]: "not-the-written-bytes" } }) },
  { status: 0, stdout: JSON.stringify({ ...response, data: { ...response.data, unexpected: "AA==" } }) },
  { status: 0, stdout: JSON.stringify({ ...response, metadata: { ...response.metadata, resourceVersion: "" } }) },
  { status: 0, stdout: JSON.stringify({ ...response, metadata: { ...response.metadata, uid: fixtureValue } }) },
  {
    status: 0,
    stdout: JSON.stringify({ ...response, metadata: { ...response.metadata, resourceVersion: fixtureValue } }),
  },
])("refuses an uncertain, mismatched or failed create without exposing output", (result) => {
  let calls = 0;
  const write = createBoundDiscoveryReaderSecretPort(id, name, env, () => {
    calls++;
    return result;
  });
  assert.throws(() => write(manifest), { message: "discovery-reader-secret-create-unconfirmed" });
  assert.throws(() => write(manifest), { message: "discovery-reader-secret-create-refused" });
  assert.equal(calls, 1);
});
