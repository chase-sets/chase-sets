import { expect, it, vi } from "vitest";

import { proveDiscoveryStagingWriter } from "./discovery-staging-writer-authority.mjs";

const head = "a".repeat(40);
const digest = `sha256:${"b".repeat(64)}`;
const input = {
  head,
  runId: "100",
  runAttempt: 1,
  token: "synthetic",
  now: "2026-11-30T14:45:00.000Z",
  cwd: ".",
};
const receipt = {
  deployedHead: head,
  runId: "100",
  runAttempt: 1,
  imageDigest: digest,
  omitted: "should never flow to the caller",
};

it("returns only the reviewed applied writer after checking the canonical writer paths", async () => {
  const selectDeployment = vi.fn(async () => ({ stop: null, deployment: receipt }));
  const git = vi.fn(async () => ({ exitCode: 0 }));
  await expect(proveDiscoveryStagingWriter(input, { selectDeployment, git })).resolves.toEqual({
    head,
    runId: "100",
    runAttempt: 1,
    imageDigest: digest,
  });
  expect(selectDeployment).toHaveBeenCalledExactlyOnceWith({
    token: "synthetic",
    now: input.now,
    requestTimeoutMs: 20_000,
    maxAgeSeconds: 86_400,
  });
  expect(git).toHaveBeenCalledExactlyOnceWith(
    [
      "--no-optional-locks",
      "diff",
      "--quiet",
      "3a338b32687a8c9cd1c999ceaaaaa07d89582579",
      head,
      "--",
      "bounded-contexts/discovery/features/search/read-model/projection.ts",
      "bounded-contexts/discovery/features/search/read-model/suggestion-reader-view.ts",
      "bounded-contexts/discovery/support/runtime-support/search-identity-terms-population.ts",
    ],
    { cwd: "." },
  );
});

it("stops at an indeterminate deployment rather than falling back to the last good writer", async () => {
  const selectDeployment = vi.fn(async () => ({ stop: "deploy-outcome-indeterminate", deployment: null }));
  const git = vi.fn();
  await expect(proveDiscoveryStagingWriter(input, { selectDeployment, git })).rejects.toThrow(
    "discovery-staging-deploy-not-proven",
  );
  expect(git).not.toHaveBeenCalled();
});

it.each([{ deployedHead: "b".repeat(40) }, { runId: "101" }, { runAttempt: 2 }, { imageDigest: "some:mutable-tag" }])(
  "refuses a different or unpinned writer: %j",
  async (change) => {
    const selectDeployment = vi.fn(async () => ({ stop: null, deployment: { ...receipt, ...change } }));
    const git = vi.fn();
    await expect(proveDiscoveryStagingWriter(input, { selectDeployment, git })).rejects.toThrow(
      "discovery-staging-writer-release-mismatch",
    );
    expect(git).not.toHaveBeenCalled();
  },
);

it.each([
  [1, "source-changed"],
  [128, "source-unavailable"],
])("refuses a modified writer or an unreadable Git comparison (%s)", async (exitCode, reason) => {
  const selectDeployment = vi.fn(async () => ({ stop: null, deployment: receipt }));
  const git = vi.fn(async () => ({ exitCode }));
  await expect(proveDiscoveryStagingWriter(input, { selectDeployment, git })).rejects.toThrow(
    `discovery-staging-writer-${reason}`,
  );
});

it("rejects non-SHA input before calling GitHub or git", async () => {
  const selectDeployment = vi.fn();
  const git = vi.fn();
  await expect(proveDiscoveryStagingWriter({ ...input, head: "main" }, { selectDeployment, git })).rejects.toThrow(
    "discovery-staging-writer-input-invalid",
  );
  expect(selectDeployment).not.toHaveBeenCalled();
  expect(git).not.toHaveBeenCalled();
});
