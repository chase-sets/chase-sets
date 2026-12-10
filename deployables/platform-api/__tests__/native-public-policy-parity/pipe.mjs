import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";

// The Rust bytes are the reviewed fixed owner statement, not a query supplied by the fixture JSON.
const reviewedSql = "c39105b21d65fc26c1327080f8a7414d0ecbd21dc7db09e62640655f5c34bb87";
export const home = {
  "commercial-terms.marketplace-sales-fee-schedule": "commercial",
  "commercial-terms.checkout-processing-fee": "commercial",
  "settlement.clearance-window": "settlement",
  "settlement.payout-bounds": "settlement",
  "settlement.payout-fee": "settlement",
  "platform-operations.rate-limits": "operations",
  "platform-operations.support-deadlines": "operations",
};
export const path = "/api/public-presence/policy-values?asOf=1999-01-01&policyKey=internal";
export const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

export function admittedQuery(message) {
  const { kind, owner, sql, params } = message ?? {};
  if (
    kind !== "query" ||
    typeof sql !== "string" ||
    digest(sql) !== reviewedSql ||
    !Array.isArray(params) ||
    params.length !== 1 ||
    typeof params[0] !== "string" ||
    !Object.hasOwn(home, params[0]) ||
    home[params[0]] !== owner
  ) {
    throw new Error("Refused an unreviewed owner read.");
  }
  return { owner, sql, params };
}

export async function request(executable, inputs, execute) {
  const child = spawn(executable, ["--pipe"], { env: {}, stdio: ["pipe", "pipe", "ignore"], timeout: 10_000 });
  const closed = new Promise((resolve) => {
    child.once("error", () => resolve(null));
    child.once("close", resolve);
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  child.stdin.on("error", () => {
    // Early closure still has to pass the exit and result checks.
  });
  let result;
  let reads = 0;
  try {
    child.stdin.write(JSON.stringify(inputs) + "\n");
    for await (const line of lines) {
      const message = JSON.parse(line);
      assert.ok(!result, "unexpected output after HTTP result");
      if (message.kind === "result") {
        result = message;
        child.stdin.end();
      } else {
        assert.ok(++reads <= 14, "unexpected extra owner read");
        const rows = await execute(admittedQuery(message));
        child.stdin.write(JSON.stringify({ rows }) + "\n");
      }
    }
    assert.equal(await closed, 0, "fixture executable did not exit cleanly");
    assert.ok(result, "fixture executable returned no response");
    return result;
  } finally {
    lines.close();
    child.stdin.destroy();
    child.kill();
    await closed;
  }
}
