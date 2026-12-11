import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import { createPostgresPlatformControlPlane } from "../../../infrastructure/platform-runtime/control-plane.ts";

const executable = process.argv[2];
assert.ok(executable && isAbsolute(executable), "Pass the absolute compiled Rust example path.");

const cases = [
  { title: "claim, renew, and release with a bigint above JavaScript's safe integer" },
  {
    title: "names and metadata are binds; stale renewal is a normal refusal",
    leaseName: "projection:'a",
    ownerId: "worker-ç",
    metadata: { payload: "two\\lines\n", holder: ["a", "b"] },
    token: "9223372036854775807",
    renewRows: 0,
  },
  { title: "a competing live owner leaves no receipt", claim: "unclaimed" },
  { title: "an inconclusive acquire never becomes an ordinary lost claim", claim: "transport" },
  { title: "null row count on renewal is a refusal", renewRows: null },
  { title: "a transport failure is returned separately from renewal refusal", renewTransport: true },
  { title: "an inconclusive release is returned to the caller", releaseTransport: true },
];

const defaults = {
  leaseName: "projection:parity",
  ownerId: "worker-parity",
  ttlMs: 30_000,
  renewTtlMs: 45_000,
  token: "9007199254740993",
  expiresAtMs: Date.parse("2026-11-30T00:00:30.000Z"),
  claim: "claimed",
  renewRows: 1,
};
const normalizeStatement = (statement) => statement.trim().replace(/\s+/g, " ");
function rust(input) {
  return JSON.parse(
    execFileSync(executable, [], {
      input: JSON.stringify(input),
      env: {},
      encoding: "utf8",
      timeout: 5_000,
    }),
  );
}

for (const entry of cases) {
  const input = { ...defaults, ...entry };
  const queries = [];
  const control = createPostgresPlatformControlPlane({
    async query(statement, params) {
      const normalized = normalizeStatement(statement);
      if (queries.length === 0) {
        queries.push({
          statement: normalized,
          params: [params[0], params[1], String(params[2]), JSON.parse(params[3])],
        });
        if (input.claim === "transport") throw new Error("transport");
        return {
          rows:
            input.claim === "unclaimed"
              ? []
              : [
                  {
                    lease_name: input.leaseName,
                    owner_id: input.ownerId,
                    fencing_token: input.token,
                    expires_at: new Date(input.expiresAtMs),
                  },
                ],
        };
      }
      if (queries.length === 1) {
        queries.push({ statement: normalized, params: [...params.slice(0, 3), String(params[3])] });
        if (input.renewTransport) throw new Error("transport");
        return { rowCount: input.renewRows };
      }
      queries.push({ statement: normalized, params });
      if (input.releaseTransport) throw new Error("transport");
      return { rows: [] };
    },
    connect() {
      throw new Error("Lease operations should issue only their single fixed statement.");
    },
  });

  const lease = await control.acquireLease(input).catch((error) => ({ error: error.message }));
  let expected = lease;
  if (lease?.leaseName) {
    const { expiresAt, ...rest } = lease;
    expected = {
      ...rest,
      expiresAtMs: Date.parse(expiresAt),
      renewed: await control.renewLease(lease, input.renewTtlMs).catch((error) => error.message),
      released: await control.releaseLease(lease).then(
        () => "ok",
        (error) => error.message,
      ),
    };
  }
  const actual = rust(input);
  assert.equal(queries.length, input.claim === "claimed" ? 3 : 1, entry.title);
  assert.deepEqual(
    actual.queries.map(({ statement, params }) => ({ statement: normalizeStatement(statement), params })),
    queries,
    entry.title,
  );
  assert.deepEqual(actual.result, expected, entry.title);
}

for (const override of [{ claim: "wrong-owner" }, { claim: "wrong-name" }, { token: "0" }]) {
  const evidence = rust({ ...defaults, ...override });
  assert.equal(evidence.queries.length, 1);
  assert.deepEqual(evidence.result, { error: "invalid-receipt" });
}
console.log(`Worker leases: ${cases.length} incumbent/Rust comparisons and 3 malformed receipt refusals matched.`);
