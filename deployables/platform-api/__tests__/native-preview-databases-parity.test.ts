import { spawn } from "node:child_process";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import type { PlatformApiBootstrapConfig } from "../src/config";
import { ensurePreviewPostgresDatabases } from "../src/preview-postgres";
import { parityConfig } from "./native-parity/config";
import { sides, type Side } from "./native-parity/databases";

const config = parityConfig();
/** As a secret store may make one. */
const odd = `p'w"\\ %/?#ü`;

type Passwords = Readonly<Record<"auth" | "discovery" | "control", string>>;
const first: Passwords = { auth: "first-auth", discovery: odd, control: "first-control" };

// Both sides work in one cluster, where a login is known everywhere, so each has names of its own.
describe.skipIf(!config)("the databases of a preview, made by both", { timeout: 300_000 }, () => {
  const cleanups: (() => Promise<unknown>)[] = [];
  let tls: Readonly<{ port: number; ca: string }>;
  const nameOf = (side: Side, name: keyof Passwords) => `${side}_${name}${name === "auth" ? ` "odd" name` : ""}`;

  /** The address of a login's own database, or of the superuser's. */
  function address(side: Side | "admin", login?: string, password?: string, database = login): string {
    if (!config) throw new Error("not asked for");
    const url = new URL(config.url);
    if (login !== undefined) url.username = encodeURIComponent(login);
    if (password !== undefined) url.password = encodeURIComponent(password);
    if (database !== undefined) url.pathname = `/${encodeURIComponent(database)}`;
    if (side === "native") {
      url.hostname = "localhost";
      url.port = String(tls.port);
      url.search = String(new URLSearchParams({ sslmode: "verify-full", uselibpqcompat: "true", sslrootcert: tls.ca }));
    }
    return url.href;
  }
  async function asked<T extends Record<string, unknown>>(url: string, sql: string, values: unknown[] = []) {
    const pools = createMultiContextTestPools({ one: url });
    try {
      return (await pools.one.query<T>(sql, values)).rows;
    } finally {
      await closeMultiContextTestPools(pools);
    }
  }
  const admin = (sql: string, values: unknown[] = []) => asked(address("admin"), sql, values);

  beforeAll(async () => {
    if (!config) return;
    const directory = await mkdtemp(join(tmpdir(), "native-preview-databases-"));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const certificates = await createCertificates(directory);
    const ca = join(directory, "native-preview-databases-ca.pem");
    await copyFile(certificates.caA, ca);
    const proxy = await startTlsProxy(certificates.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    cleanups.push(() => proxy.close());
    tls = { port: proxy.port, ca };
  });
  afterAll(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
  });

  const urls = (side: Side, passwords: Passwords) => {
    const own = (name: keyof Passwords) => address(side, nameOf(side, name), passwords[name]);
    return { auth: own("auth"), discovery: own("discovery"), control: own("control") };
  };
  async function typescript(passwords: Passwords) {
    const { control, ...contextDatabaseUrls } = urls("typescript", passwords);
    await ensurePreviewPostgresDatabases({
      previewPostgresAdminUrl: address("typescript"),
      controlDatabaseUrl: control,
      workSignalDatabaseUrl: control,
      contextDatabaseUrls,
      contextWaiterDatabaseUrls: { discovery: contextDatabaseUrls.discovery },
    } as unknown as PlatformApiBootstrapConfig);
  }
  async function native(passwords: Passwords, settings: Readonly<Record<string, string>> = {}) {
    const all = urls("native", passwords);
    const child = spawn(config?.binary ?? "", ["preview-databases"], {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH,
        DEPLOYMENT_ENVIRONMENT: "test",
        CHASE_SETS_DEV_POSTGRES_CA: tls.ca,
        PLATFORM_PREVIEW_POSTGRES_ADMIN_URL: address("native"),
        DATABASE_URL_AUTH: all.auth,
        DATABASE_URL_DISCOVERY: all.discovery,
        DATABASE_URL_DISCOVERY_WAITER: all.discovery,
        PLATFORM_CONTROL_DATABASE_URL: all.control,
        PLATFORM_WORK_SIGNAL_DATABASE_URL: all.control,
        ...settings,
      },
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", (chunk: Buffer) => {
        output += chunk.toString();
      });
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    for (const secret of [...Object.values(passwords), config?.url.password ?? "", "localhost", "native_"])
      expect(output).not.toContain(secret);
    return { isFine: code === 0, output };
  }

  /** What a side has, by the names both have, and that each login reaches its own database with its password. */
  async function made(side: Side, passwords: Passwords) {
    const plain = (value: unknown) => JSON.parse(JSON.stringify(value).replaceAll(`${side}_`, "")) as unknown;
    const roles = await admin(
      `SELECT to_jsonb(r) - ARRAY['oid', 'rolpassword'] AS role FROM pg_roles r WHERE starts_with(rolname, $1) ORDER BY rolname`,
      [`${side}_`],
    );
    const databases = await admin(
      `SELECT datname, pg_get_userbyid(datdba) AS owner, datacl::text, pg_encoding_to_char(encoding) AS encoding, datcollate
        FROM pg_database WHERE starts_with(datname, $1) ORDER BY datname`,
      [`${side}_`],
    );
    const extensions: unknown[] = [];
    for (const name of ["auth", "discovery", "control"] as const) {
      const login = nameOf(side, name);
      extensions.push(
        await asked(
          address("admin", login, passwords[name]),
          "SELECT current_user AS login, current_database() AS database, extname, extversion FROM pg_extension ORDER BY extname",
        ),
      );
    }
    return plain({ roles, databases, extensions });
  }
  async function same(passwords: Passwords) {
    const native = await made("native", passwords);
    expect(native).toEqual(await made("typescript", passwords));
    return JSON.stringify(native);
  }

  it("makes nothing outside a preview", async () => {
    const { isFine, output } = await native(first, { DEPLOYMENT_ENVIRONMENT: "staging" });
    expect(isFine).toBe(false);
    expect(output).toContain("is for previews alone");
    expect((await native(first, { PLATFORM_PREVIEW_POSTGRES_ADMIN_URL: "" })).isFine).toBe(true);
    expect(await admin("SELECT 1 FROM pg_roles WHERE starts_with(rolname, 'native_')")).toEqual([]);
  });

  it("makes each login with its database and the extensions", async () => {
    await typescript(first);
    const { isFine, output } = await native(first);
    expect(isFine, output).toBe(true);
    expect(output).toContain("[preview-databases] 3 logins have their databases");
    const all = await same(first);
    expect(all).toContain('"extname":"vector"');
    expect(all).toContain('"extname":"pg_trgm"');
  });

  it("gives a login its new password, and leaves the rest as it is", async () => {
    const before = await made("native", first);
    expect((await native(first)).isFine).toBe(true);
    expect(await made("native", first)).toEqual(before);

    const second: Passwords = { auth: odd, discovery: "second-discovery", control: "second-control" };
    await typescript(second);
    expect((await native(second)).isFine).toBe(true);
    await same(second);
    await expect(asked(address("admin", nameOf("native", "control"), first.control), "SELECT 1")).rejects.toThrow();
    await typescript(first);
    await native(first);
  });

  it("finishes what a run that was cut off had begun", async () => {
    for (const side of sides) {
      const quoted = (name: keyof Passwords) => `"${nameOf(side, name).replaceAll('"', '""')}"`;
      // A login without its database, a database that is still the superuser's, and one without its extensions.
      await admin(`DROP DATABASE ${quoted("auth")}`);
      await admin(`DROP DATABASE ${quoted("control")}`);
      await admin(`DROP ROLE ${quoted("control")}`);
      await admin(`CREATE DATABASE ${quoted("control")}`);
      await asked(
        new URL(address("admin", undefined, undefined, nameOf(side, "discovery"))).href,
        "DROP EXTENSION vector",
      );
    }
    await typescript(first);
    expect((await native(first)).isFine).toBe(true);
    await same(first);
  });

  it("says by its code alone why the server refused", async () => {
    const weak = address("native", nameOf("native", "control"), first.control);
    const { isFine, output } = await native(first, { PLATFORM_PREVIEW_POSTGRES_ADMIN_URL: weak });
    expect(isFine).toBe(false);
    expect(output).toMatch(/failed: a login or its database: .*42501/u);
  });
});
