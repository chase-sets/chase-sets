import { describe, expect, it } from "vitest";

import { assertPostgresWritable, classifyWritableProbe, safeFailureMessage } from "./postgres-writable-preflight.mjs";

describe("PostgreSQL writability preflight", () => {
  it.each([
    [
      { in_recovery: true, default_transaction_read_only: "off", transaction_read_only: "off", database_create: true },
      "database-recovery",
    ],
    [
      { in_recovery: false, default_transaction_read_only: "on", transaction_read_only: "off", database_create: true },
      "read-only-transaction",
    ],
    [
      { in_recovery: false, default_transaction_read_only: "off", transaction_read_only: "on", database_create: true },
      "read-only-transaction",
    ],
    [
      {
        in_recovery: false,
        default_transaction_read_only: "off",
        transaction_read_only: "off",
        database_create: false,
        schema_create: true,
      },
      "database-create-privilege",
    ],
    [
      {
        in_recovery: false,
        default_transaction_read_only: "off",
        transaction_read_only: "off",
        database_create: true,
        schema_create: false,
      },
      "database-create-privilege",
    ],
    [
      {
        in_recovery: false,
        default_transaction_read_only: "off",
        transaction_read_only: "off",
        database_create: true,
        schema_create: true,
      },
      "ok",
    ],
  ])("classifies %j as %s", (row, expected) => {
    expect(classifyWritableProbe(row)).toBe(expected);
  });

  it("runs one probe and closes the client without exposing connection details", async () => {
    const calls = [];
    class FakeClient {
      async connect() {
        calls.push("connect");
      }
      async query(sql) {
        calls.push(sql);
        return {
          rows: [
            {
              in_recovery: false,
              default_transaction_read_only: "off",
              transaction_read_only: "off",
              database_create: true,
              schema_create: true,
            },
          ],
        };
      }
      async end() {
        calls.push("end");
      }
    }
    await assertPostgresWritable({
      databaseUrl: "postgres://user:password@db.example/staging?sslrootcert=%2Fetc%2Fmanaged%2Fca.pem",
      env: { PGSSLROOTCERT: "/runner/temp/ca.pem" },
      read: () => "synthetic-ca",
      ClientCtor: FakeClient,
    });
    expect(calls).toHaveLength(3);
    expect(calls[0]).toBe("connect");
    expect(calls[1]).toContain("pg_is_in_recovery");
    expect(calls[1]).toContain("has_schema_privilege");
    expect(calls[1]).not.toContain("password");
    expect(calls[2]).toBe("end");
  });

  it("uses the runner CA path rather than the pod mount path", async () => {
    class FakeClient {
      constructor(config) {
        this.config = config;
      }
      async connect() {}
      async query() {
        expect(this.config.connectionString).toContain("sslrootcert=%2Frunner%2Fca.pem");
        return {
          rows: [
            {
              in_recovery: false,
              default_transaction_read_only: "off",
              transaction_read_only: "off",
              database_create: true,
              schema_create: true,
            },
          ],
        };
      }
      async end() {}
    }
    await assertPostgresWritable({
      databaseUrl: "postgres://user:password@db.example/staging?sslrootcert=%2Fetc%2Fpod%2Fca.pem",
      env: { PGSSLROOTCERT: "/runner/ca.pem" },
      read: () => "synthetic-ca",
      ClientCtor: FakeClient,
    });
  });

  it("maps a provider read-only failure to a fixed reason", async () => {
    class FakeClient {
      async connect() {}
      async query() {
        throw Object.assign(new Error("cannot execute CREATE TABLE in a read-only transaction"), { code: "25006" });
      }
      async end() {}
    }
    await expect(
      assertPostgresWritable({ databaseUrl: "postgres://user:password@db.example/staging", ClientCtor: FakeClient }),
    ).rejects.toThrow("read-only-transaction");
    expect(safeFailureMessage("read-only-transaction")).toBe(
      "Staging PostgreSQL writability is not verified (reason=read-only-transaction); refusing application deployment.",
    );
  });

  it.each([
    ["EAI_AGAIN", "database-unreachable"],
    ["ECONNRESET", "database-unreachable"],
    ["ENOENT", "database-tls-ca-unavailable"],
    ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "database-tls-untrusted"],
    ["ERR_TLS_CERT_ALTNAME_INVALID", "database-tls-hostname"],
  ])("maps provider transport code %s to %s", async (code, reason) => {
    class FakeClient {
      async connect() {
        throw Object.assign(new Error("provider transport failure"), { code });
      }
      async end() {}
    }
    await expect(
      assertPostgresWritable({ databaseUrl: "postgres://user:password@db.example/staging", ClientCtor: FakeClient }),
    ).rejects.toThrow(reason);
  });

  it("maps a nested provider TLS code to its fixed reason", async () => {
    class FakeClient {
      async connect() {
        throw Object.assign(new Error("provider transport failure"), {
          cause: Object.assign(new Error("certificate mismatch"), { code: "ERR_TLS_CERT_ALTNAME_INVALID" }),
        });
      }
      async end() {}
    }
    await expect(
      assertPostgresWritable({ databaseUrl: "postgres://user:password@db.example/staging", ClientCtor: FakeClient }),
    ).rejects.toThrow("database-tls-hostname");
  });

  it("maps an unreadable runner CA to the fixed TLS reason", async () => {
    await expect(
      assertPostgresWritable({
        databaseUrl: "postgres://user:password@db.example/staging",
        env: { PGSSLROOTCERT: "/runner/missing-ca.pem" },
        ClientCtor: class {},
      }),
    ).rejects.toThrow("database-tls-ca-unavailable");
  });

  it("refuses a missing URL without revealing an environment value", async () => {
    await expect(assertPostgresWritable({ databaseUrl: "" })).rejects.toThrow("database-url-missing");
  });
});
