import { expect, it } from "vitest";
import type { PgPoolClient, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createOperatorSessionGrants } from "../api/grants";

it("answers 429 once ending one grant has been tried six times within a minute", async () => {
  let updates = 0;
  const client: PgPoolClient = {
    async query<Row>(sql: string): Promise<{ rows: Row[] }> {
      if (sql.startsWith("SELECT pg_try_advisory_xact_lock")) return { rows: [{ locked: true } as Row] };
      if (sql.startsWith("SELECT id FROM catalog_operator_session_grants")) return { rows: [{ id: "grant_1" } as Row] };
      if (sql.includes("revoke_reason = 'unpair'")) {
        updates++;
        throw new Error("database unavailable");
      }
      return { rows: [] };
    },
    release() {},
  };
  const pool: PgTransactionalPool = { query: client.query, connect: async () => client };
  const services = createOperatorSessionGrants(pool);
  const unpair = () =>
    services.execute(
      "unpair",
      new Request("https://admin.example/api/catalog/operator-session/unpair", {
        method: "POST",
        headers: { Authorization: `Bearer ${"a".repeat(43)}` },
      }),
    );

  for (let attempt = 1; attempt <= 6; attempt++) expect((await unpair()).status).toBe(503);
  const refused = await unpair();

  expect(refused.status).toBe(429);
  expect(await refused.json()).toEqual({ code: "rate-limited" });
  expect(Number(refused.headers.get("Retry-After"))).toBeGreaterThan(0);
  expect(refused.headers.get("Cache-Control")).toBe("no-store");
  expect(updates).toBe(6);
});
