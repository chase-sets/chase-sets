import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "../lib/repo.mjs";
import { findStreamReadLimitViolations } from "./stream-read-limits.mjs";

const relativeFile = "bounded-contexts/example/features/orders/api/runtime.ts";
const firstPageOnly = expect.stringContaining("returns only the first page; use readCompleteStream");
const shortPage = expect.stringContaining("replaces the limit of the request it hands on");

function violationsIn(content, file = relativeFile) {
  return findStreamReadLimitViolations({ relativeFile: file, content, repoRoot });
}

describe("stream read limits", () => {
  it.each([
    "await store.readStream({ streamId });",
    "await store.readStream({ streamId, fromVersion: 1 });",
    "await deps.eventStore.readStreamInTransaction(client, { streamId });",
    'await store["readStream"]({ streamId });',
    "await store.readStream?.({ streamId } as ReadStreamInput);",
    "const { readStream } = store;\nawait readStream({ streamId });",
    "await store.readStream(all ? { streamId } : { streamId, limit: 1 });",
    "await store.readStream(input ?? { streamId });",
    "await store.readStream!({ streamId });",
    "await store.readStream({ streamId, limit: undefined });",
    "const request = { streamId };\nawait store.readStream(request);",
    "const page = { streamId };\nawait store.readStream({ ...page, fromVersion: 1 });",
  ])("rejects a read that silently returns one page: %s", (content) => {
    expect(violationsIn(content)).toEqual([{ line: content.split("\n").length, message: firstPageOnly }]);
  });

  it("rejects an adapter that shortens the page its caller asked for", () => {
    expect(violationsIn("const reader = { readStream: (input) => store.readStream({ ...input, limit: 1 }) };")).toEqual(
      [{ line: 1, message: shortPage }],
    );
  });

  it.each([
    "await store.readStream({ streamId, limit: 1 });",
    "await store.readStream({ streamId, fromVersion, limit });",
    "const request = { streamId, limit: 1 };\nawait store.readStream(request);",
    "const page = { streamId };\nawait store.readStream({ ...page, fromVersion, limit: 1 });",
    "const request = { streamId };\nconst reader = { readStream: (request) => store.readStream(request) };",
    "await store.readStream({ streamId, limit: 5, ...(omit ? { omitPayloadOf: omit } : {}) });",
    "const reader = { readStream: (input) => store.readStream(input) };",
    "const reader = { readStream: (input) => store.readStreamInTransaction(client, input) };",
    "const reader = { readStream: (input) => store.readStream({ ...input, streamId }) };",
    "await readCompleteStream(store, { streamId });",
  ])("accepts a stated limit, a request handed on and the complete reader: %s", (content) => {
    expect(violationsIn(content)).toEqual([]);
  });

  it("leaves test support alone", () => {
    const content = "await store.readStream({ streamId });";
    expect(violationsIn(content, "bounded-contexts/example/features/orders/api/orders.test-support.ts")).toEqual([]);
    expect(violationsIn(content, "bounded-contexts/example/features/orders/api/runtime-test-harness.ts")).toEqual([]);
  });

  it("guards the complete reader's own page request", () => {
    const file = "contracts/event-core/complete-stream.ts";
    const content = readFileSync(path.join(repoRoot, file), "utf8");
    expect(violationsIn(content, file)).toEqual([]);
    expect(violationsIn(content.replace("limit: EVENT_STORE_READ_PAGE_SIZE_MAX,", ""), file)).toEqual([
      { line: expect.any(Number), message: firstPageOnly },
    ]);
  });

  it("follows a contract pointer to a test that names the file", () => {
    const file = "bounded-contexts/payments/features/payments/api/reservation-sweep.ts";
    const contractTest = "bounded-contexts/payments/tests/payment-reservation-sweep.db.test.ts";
    const read = (pointer) => `// @stream-read-contract ${pointer}\nawait store.readStream({ streamId, limit: 1 });`;
    expect(violationsIn(read(contractTest), file)).toEqual([]);
    expect(violationsIn(read("bounded-contexts/payments/tests/gone.db.test.ts"), file)).toEqual([
      { line: 1, message: "stream read contract test does not exist: bounded-contexts/payments/tests/gone.db.test.ts" },
    ]);
    expect(violationsIn(read(contractTest))).toEqual([
      { line: 1, message: `stream read contract test does not name this file: ${contractTest}` },
    ]);
  });
});
