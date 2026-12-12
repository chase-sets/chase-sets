import { expect, it } from "vitest";
import {
  assertDisposableWorkerParityDatabase,
  disposableWorkerParityToken,
  disposableWorkerParityUrl,
} from "./worker-parity-db.test-support";

const token = "1".repeat(64);
const marked = { database_name: "worker_control_plane_parity", identity: `worker-rust-parity:${token}` };
const url = "postgresql://synthetic@127.0.0.1:61234/worker_control_plane_parity";

it("only accepts the dedicated loopback database and a well-formed run token", () => {
  expect(disposableWorkerParityUrl(url)).toBe(url);
  expect(disposableWorkerParityToken(token)).toBe(token);
  for (const invalid of [
    undefined,
    url.replace("127.0.0.1", "example.invalid"),
    url.replace("127.0.0.1", "localhost"),
    url.replace(":61234", ""),
    url.replace("worker_control_plane_parity", "other"),
    `${url}?host=example.invalid`,
  ]) {
    expect(() => disposableWorkerParityUrl(invalid)).toThrow("requires the dedicated loopback");
  }
  for (const invalid of [undefined, "", "a".repeat(63), "g".repeat(64)]) {
    expect(() => disposableWorkerParityToken(invalid)).toThrow("requires a disposable database token");
  }
});

it("reads only the database identity and refuses an unmarked or differently marked database", async () => {
  for (const rows of [
    [{ ...marked, identity: null }],
    [{ ...marked, identity: `worker-rust-parity:${"2".repeat(64)}` }],
    [{ ...marked, database_name: "other" }],
    [marked, marked],
    [],
    [marked],
  ]) {
    const reads: string[] = [];
    const verify = assertDisposableWorkerParityDatabase(
      {
        async query(sql) {
          reads.push(sql);
          return { rows };
        },
      },
      token,
    );
    if (rows.length === 1 && rows[0] === marked) await expect(verify).resolves.toBeUndefined();
    else await expect(verify).rejects.toThrow("refused an unbound database");
    expect(reads).toEqual([
      `SELECT datname AS database_name, pg_catalog.shobj_description(oid, 'pg_database') AS identity
  FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database()`,
    ]);
  }
});
