import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "../lib/repo.mjs";
import {
  discoverOwnerWriters,
  enrollmentErrors,
  eventStoreMutation,
  ownerWriterSourcePaths,
  ownerWriterSources,
} from "./owner-writer-enrollment-census.mjs";

const manifest = JSON.parse(
  readFileSync(path.join(repoRoot, "scripts/check-structure/owner-writer-enrollment.json"), "utf8"),
);
const sourcePaths = ownerWriterSourcePaths();
const matches = (files, ...patterns) =>
  files.filter((file) => {
    const text = readFileSync(path.join(repoRoot, file), "utf8");
    return patterns.some((pattern) => pattern.test(text));
  });
const sourceScopes = Map.groupBy(sourcePaths, (file) => file.split("/").slice(0, 2).join("/"));
describe("owner writer enrollment census", () => {
  it("binds Pricing predicate writers to the shared append adapters and their omission controls", () => {
    const source = (file) => readFileSync(path.join(repoRoot, file), "utf8");
    const adapter = source("infrastructure/event-core-postgres/event-store.ts");
    const proof = source("deployables/platform-api/__tests__/owner-predicate-enrollment.db.test.ts");
    expect(proof).toContain('"detects omission of %s enrollment"');
    for (const [kind, { boundary, selection, sink }] of Object.entries(manifest.pricingPredicateWriters)) {
      expect(source(boundary), kind).toContain(selection);
      if (sink.startsWith("appendTo")) {
        const start = adapter.indexOf(`${sink} (`);
        expect(start, kind).toBeGreaterThan(0);
        const next = adapter.indexOf("\n    appendTo", start + 1);
        expect(adapter.slice(start, next < 0 ? undefined : next), kind).toContain("await enrollPredicates");
      } else expect(source(boundary), kind).toContain(sink);
      expect(proof, kind).toContain(JSON.stringify(kind));
    }
  });
  // Channels keeps no writer list: its store refuses a Connection event that nothing closed the grants for.
  it("gives every Channels writer the store that refuses an unclosed Connection", () => {
    const guarded = "bounded-contexts/channels/features/connections/api/owner-epochs.ts";
    const guard = readFileSync(path.join(repoRoot, guarded), "utf8");
    expect(guard).toContain("createPostgresEventStore({ ...config, configurationEpochKey: connectionOwnerKey })");
    const channels = sourcePaths.filter((file) => file.startsWith("bounded-contexts/channels/"));
    const others = sourcePaths.filter((file) => !file.startsWith("bounded-contexts/channels/"));
    expect(matches(channels, /createPostgresEventStore/u, eventStoreMutation)).toEqual([guarded]);
    expect(matches(others, /channels\.connection-(?!health|attention)/u)).toEqual([]);
  });
  // Inventory keeps no writer list either: one file builds its store, and hands out only a reader and the stock
  // reservations, which close what others reserved on the stock before they append.
  it("keeps Inventory's writing store behind the stock reservations", () => {
    const inventory = sourcePaths.filter((file) => file.startsWith("bounded-contexts/inventory/"));
    const others = sourcePaths.filter((file) => !file.startsWith("bounded-contexts/inventory/"));
    expect(matches(inventory, /createPostgresEventStore/u)).toEqual([
      "bounded-contexts/inventory/support/runtime-support/event-store.ts",
    ]);
    expect(matches(inventory, eventStoreMutation)).toEqual([]);
    // A migration's data step gets a store of its own and has to close the stock itself.
    expect(matches(inventory, /\.appendToStreams?InTransaction\b/u)).toEqual([
      "bounded-contexts/inventory/features/inventory-items/api/stock-reservations.ts",
      "bounded-contexts/inventory/features/inventory-items/read-model/schema.ts",
    ]);
    const stock = matches(others, /inventory\.(?:item|hold|channel-stock-allocation)-/u);
    expect(matches(stock, /appendToStream|createAggregateCommandHandler|commandHandler/u, eventStoreMutation)).toEqual(
      [],
    );
  });
  it.each([...sourceScopes])("closes every append, handler and SQL writer in %s", (_scope, files) => {
    const selected = new Set(files);
    expect(
      enrollmentErrors(discoverOwnerWriters(ownerWriterSources(files)), {
        writers: manifest.writers.filter((writer) => selected.has(writer.file)),
      }),
    ).toEqual([]);
  });
  it("covers every manifest writer in the complete discovered source inventory", () => {
    expect(manifest.writers.filter((writer) => !sourcePaths.includes(writer.file))).toEqual([]);
  });
  it("enrolls the linked-platform principal admitted with listings.manage and every physical delegation SQL writer", () => {
    expect(manifest.keys).toContain("delegation/<delegationId>");
    const writers = manifest.writers.filter((row) => row.sink === "delegation SQL");
    expect(writers.map((row) => row.symbol.split(" > ").at(-1)).sort()).toEqual([
      "advance",
      "grant",
      "revokeAuthorization",
      "revokeToken",
      "rotateRefreshToken",
    ]);
    expect(writers.every((row) => row.disposition === "enrolled" && row.keys.includes("delegation"))).toBe(true);
  });
  it("discovers Session streams, physical SQL tokens and projection-only Session writers", () => {
    expect(manifest.owners).toContain("auth");
    expect(manifest.keys).toContain("session/<sessionId>");
    const tokens = manifest.writers.filter((row) => row.sink === "session SQL");
    expect(tokens.map((row) => row.symbol)).toContain("upsertSessionToken");
    // Moving an expiry earlier is the one token write outside the closure: the Session's own ending follows it.
    const outside = tokens.filter((row) => row.disposition !== "enrolled");
    expect(outside.map((row) => [row.symbol, row.disposition, Boolean(row.foldTest)])).toEqual([
      ["stopOtherSignIns", "excluded", true],
    ]);
    const projections = manifest.writers.filter(
      (row) => row.file === "bounded-contexts/auth/features/sessions/read-model/projection.ts",
    );
    expect(projections.length).toBeGreaterThan(0);
    expect(projections.every((row) => row.disposition === "excluded" && row.foldTest)).toBe(true);
  });
  it("binds every enrollment and exclusion to an existing source symbol and executable proof", () => {
    for (const row of manifest.writers) {
      const [sourcePath, sourceSymbol] = (row.enrollment ?? row.sourceSymbol).split("::");
      const code = readFileSync(path.join(repoRoot, sourcePath), "utf8");
      for (const symbol of sourceSymbol.split(" > ")) expect(code).toContain(symbol);
      if (row.foldTest) {
        const [testPath, title] = row.foldTest.split("::");
        expect(readFileSync(path.join(repoRoot, testPath), "utf8")).toContain(title);
      }
    }
    const fence = readFileSync(
      path.join(repoRoot, "bounded-contexts/identity/features/account-management/api/fences.ts"),
      "utf8",
    );
    expect(fence.indexOf("await ownerEpochs.enroll(client, inputs)")).toBeLessThan(
      fence.indexOf("return store.appendToStreamsInTransaction(client, inputs)"),
    );
  });
  it.each([
    `const hidden = 'identity.account-' + id; function planted() { return store.appendToStream({ streamId: hidden, events }); }`,
    `const hidden = 'identity.user-' + id; function planted() { return renamed.appendToStreams([{ streamId: hidden, events }]); }`,
    `const save = store.appendToStream; const hidden = 'identity.account-' + id; function planted() { return save({streamId: hidden, events}); }`,
    `const hidden = 'identity.' + 'account-' + id; function planted() { return store.appendToStream({streamId: hidden, events}); }`,
    "const table = 'event_store_events'; const hidden = 'identity.user-' + id; function planted() { return db.query(`INSERT INTO ${table} (stream_id) VALUES ($1)`, [hidden]); }",
    `function planted() { return db.query('INSERT INTO event_store_events (stream_id) VALUES ($1)', ['identity.membership-' + id]); }`,
    `function planted() { return db.query('UPDATE event_store_events SET payload = $1 WHERE stream_id = $2', [payload, 'identity.account-' + id]); }`,
    `const query = 'unrelated'; function planted() { return db.query('INSERT INTO event_store_events (stream_id) VALUES ($1)', ['identity.user-' + id]); }`,
    `const append = 'unrelated'; function planted() { return store.append({streamId: 'identity.membership-' + id, events}); }`,
    `const a = 'qu'; const b = 'ery'; const method = a + b; function planted() { return db[method]('INSERT INTO event_store_events (stream_id) VALUES ($1)', ['identity.account-' + id]); }`,
    `const method = 'qu' + 'ery'; const save = db[method]; function planted() { return save('INSERT INTO event_store_events (stream_id) VALUES ($1)', ['identity.user-' + id]); }`,
    `function planted() { return db.query('UPDATE identity_linked_platform_authorizations SET status = $1 WHERE authorization_id = $2', ['revoked', id]); }`,
    `const table = 'identity_linked_platform_authorizations'; function planted() { return db.query('INSERT INTO ' + table + ' (authorization_id) VALUES ($1)', [id]); }`,
    `function planted() { return db.query('DELETE FROM identity_linked_platform_authorizations WHERE authorization_id = $1', [id]); }`,
    `function planted() { return db.query('UPDATE identity_session_tokens SET token_hash = $1 WHERE session_id = $2', [hash, id]); }`,
    `const table = 'identity_session_tokens'; const method = 'qu' + 'ery'; const save = db[method]; function planted() { return save('INSERT INTO ' + table + ' (session_id) VALUES ($1)', [id]); }`,
    `function planted() { return db.query('DELETE FROM identity_session_tokens WHERE session_id = $1', [id]); }`,
    `const hidden = 'auth.' + 'session-' + id; function planted() { return store.appendToStream({ streamId: hidden, events }); }`,
    `function planted() { return db.query('UPDATE identity_sessions SET user_id = $1 WHERE session_id = $2', [user, id]); }`,
    `function planted() { return db.query('TRUNCATE TABLE identity_session_tokens'); }`,
    `const table = 'identity_session_tokens'; const save = db.query.bind(db); function planted() { return save('DELETE FROM ' + table + ' WHERE session_id = $1', [id]); }`,
  ])("rejects a planted unenrolled physical writer regardless of path vocabulary", (code) => {
    const sites = discoverOwnerWriters({ "packages/innocent/adapter.ts": code });
    expect(sites).toHaveLength(1);
    expect(enrollmentErrors(sites, { writers: [] })[0]).toContain("UNKNOWN writer");
  });
  it("requires source symbols and fold proof for exclusions", () => {
    const site = { file: "x.ts", symbol: "x", sink: "store.appendToStream", keys: ["account"] };
    expect(enrollmentErrors([site], { writers: [{ ...site, disposition: "excluded" }] })).toEqual([
      expect.stringContaining("unproven exclusion"),
    ]);
  });
  it("does not classify a read-only event-store dependency as an event-store mutation", () => {
    const code = `function upsertSecret() {
      return db.query('WITH owner AS (SELECT current_version FROM event_store_streams FOR UPDATE) INSERT INTO identity_api_key_secrets SELECT * FROM owner');
    }`;
    expect(discoverOwnerWriters({ "bounded-contexts/identity/features/api-keys/api/secret-store.ts": code })).toEqual(
      [],
    );
  });
  it("does not classify a read-only delegation dependency as a delegation mutation", () => {
    const code = `function remember() {
      return db.query('INSERT INTO identity_audit SELECT * FROM identity_linked_platform_authorizations');
    }`;
    expect(discoverOwnerWriters({ "bounded-contexts/identity/support/audit.ts": code })).toEqual([]);
  });
});
