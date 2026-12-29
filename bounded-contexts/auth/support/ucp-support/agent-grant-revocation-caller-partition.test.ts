import { readdirSync, readFileSync } from "node:fs";
import { resolve, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const oauthPath = "bounded-contexts/auth/support/ucp-support/oauth.ts";
const ownerPath = "bounded-contexts/identity/features/agent-grants/api/revocation.ts";
const identityServicesPath = "bounded-contexts/identity/support/runtime-support/services.ts";
const identityMountPath = "bounded-contexts/identity/support/runtime-support/mounted-agent-authorizations.ts";
const identityServerPath = "bounded-contexts/identity/server.ts";
const appPath = "deployables/platform-api/src/app.ts";
const mountedRevocations = "agentGrantRevocations: identityAgentAuthorizations.agentGrantRevocations";
const allowed = new Set([
  oauthPath,
  ownerPath,
  // Every agent access a User granted before the first contact method they proved.
  "bounded-contexts/identity/features/agent-grants/api/end-user-grants.ts",
  "bounded-contexts/identity/support/ucp-support/linked-platform-authorizations.ts",
  "bounded-contexts/auth/features/agent-grants/api/revocation.ts",
  "bounded-contexts/auth/support/runtime-support/worker-jobs.ts",
]);
function callers(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) return [];
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) return callers(path);
    return /\.(ts|tsx|mts|mjs|cjs|js)$/.test(entry.name) &&
      !/\.(test|spec)\./.test(entry.name) &&
      !path.includes("__tests__")
      ? [path]
      : [];
  });
}
function assertPartition(sources: ReadonlyMap<string, string>) {
  const unclassified = [...sources]
    .filter(
      ([path, source]) =>
        /resumeAgentGrantRevocation\(|effects\.(cleanup|advance)\(|UPDATE identity_linked_platform_authorizations[\s\S]{0,150}SET status = 'revoked'|\.revoke(Token|Authorization)\(/.test(
          source,
        ) && !allowed.has(path),
    )
    .map(([path]) => path);
  expect(unclassified).toEqual([]);
  expect(sources.get(oauthPath)?.match(/await resumeAgentGrantRevocation\(/g)).toHaveLength(2);
  const app = sources.get(appPath);
  expect(app).toMatch(
    /import\s*\{[^}]*\breadIdentityMountedAgentAuthorizations,?[^}]*\}\s*from "@chase-sets\/identity\/server";/,
  );
  expect(app).toContain(
    "const identityAgentAuthorizations = readIdentityMountedAgentAuthorizations(runtime.services.identity);",
  );
  expect(app).toContain(mountedRevocations);
  expect(sources.get(identityServerPath)).toMatch(
    /export\s*\{[^}]*\breadIdentityMountedAgentAuthorizations,?[^}]*\}\s*from "\.\/support\/runtime-support\/mounted-agent-authorizations";/,
  );
  expect(sources.get(identityMountPath)).toContain(
    'const revocations = readMountedOwner(services, "agentGrantRevocations");',
  );
  expect(sources.get(identityServicesPath)).toContain(
    "agentGrantRevocations: createAgentGrantRevocations(pool, postgresEventStore, undefined, ownerEpochs)",
  );
  expect(sources.get(oauthPath)?.match(/return withMode\(async\s*\(?activated\)?/g)).toHaveLength(2);
  expect(sources.get(oauthPath)?.match(/if \(!activated\)/g)).toHaveLength(2);
  expect(sources.get("deployables/platform-api/scripts/activate-agent-grant-revocation.mts")).toMatch(
    /input\.owner\.activate\(\s*proof,/,
  );
  expect(
    [...sources]
      .filter(([, source]) => /\.revokeSavedCheckoutInstrumentsForAgentGrant\s*\(/.test(source))
      .map(([path]) => path),
  ).toEqual([]);
}

describe("agent-grant-revocation-caller-partition", () => {
  const sources = new Map(
    ["bounded-contexts", "deployables", "infrastructure", "contracts", "packages", "scripts"]
      .flatMap((path) => callers(resolve(root, path)))
      .map((path) => [relative(root, path).replaceAll("\\", "/"), readFileSync(path, "utf8")]),
  );
  it("classifies token, Account, coordinator, owner and recovery; CLI/seed/bootstrap/reconciliation revoke writers are zero", () =>
    assertPartition(sources));
  it("rejects an unclassified sibling rather than accepting a one-route census", () => {
    const sibling = new Map(sources).set(
      "bounded-contexts/auth/features/unclassified.ts",
      "await resumeAgentGrantRevocation(effects, state, context)",
    );
    expect(() => assertPartition(sibling)).toThrow();
  });
  it("rejects omitted token caller and omitted production composition with all other inputs fixed", () => {
    const omittedToken = new Map(sources).set(
      oauthPath,
      sources.get(oauthPath)!.replace("await resumeAgentGrantRevocation(", "await omittedTokenRevokeCaller("),
    );
    expect(() => assertPartition(omittedToken)).toThrow();
    const omittedComposition = new Map(sources).set(
      appPath,
      sources.get(appPath)!.replace(mountedRevocations, "agentGrantRevocations: undefined"),
    );
    expect(() => assertPartition(omittedComposition)).toThrow();
    const nonTransactionalStore = new Map(sources).set(
      identityServicesPath,
      sources
        .get(identityServicesPath)!
        .replace(
          "createAgentGrantRevocations(pool, postgresEventStore, undefined, ownerEpochs)",
          "createAgentGrantRevocations(pool, eventStore, undefined, ownerEpochs)",
        ),
    );
    expect(() => assertPartition(nonTransactionalStore)).toThrow();
    const omittedTopology = new Map(sources).set(
      identityServicesPath,
      sources
        .get(identityServicesPath)!
        .replace(
          "createAgentGrantRevocations(pool, postgresEventStore, undefined, ownerEpochs)",
          "createAgentGrantRevocations(pool, postgresEventStore)",
        ),
    );
    expect(() => assertPartition(omittedTopology)).toThrow();
  });
  it("rejects an owner adapter detached from the Identity runtime", () => {
    const detachedOwner = new Map(sources).set(
      appPath,
      sources
        .get(appPath)!
        .replace(
          "readIdentityMountedAgentAuthorizations(runtime.services.identity)",
          "readIdentityMountedAgentAuthorizations(undefined)",
        ),
    );
    expect(() => assertPartition(detachedOwner)).toThrow();
  });
});
