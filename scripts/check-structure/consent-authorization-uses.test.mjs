import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { gitListingOptions } from "../lib/git-listing.mjs";
import { repoRoot } from "../lib/repo.mjs";

// Identity records or withdraws a Consent only with an authorization from one of the authorizeConsentFor... functions.
// Whoever calls one decides whose Consent may change, so every use is listed here with its reason.
const consents = "bounded-contexts/identity/features/consents";
const declaration = `${consents}/domain/consent-recording-authorization.ts`;
const route = `${consents}/api/route.ts`;
const runtime = `${consents}/api/runtime.ts`;
const permitted = {
  [declaration]: {
    uses: ["authorizeConsentForActor", "authorizeConsentForProvisioning", "authorizeConsentForSelfRegistration"],
    reason: "declares them",
  },
  "bounded-contexts/identity/api.ts": {
    uses: ["authorizeConsentForSelfRegistration"],
    reason: "a registration records the new user's verified Consents",
  },
  "bounded-contexts/identity/features/account-management/api/owners.ts": {
    uses: ["authorizeConsentForActor"],
    reason: "an owner change withdraws the signed-in user's Consent",
  },
  [route]: { uses: ["authorizeConsentForActor"], reason: "the signed-in user withdraws a Consent" },
  [`${consents}/api/terms-route.ts`]: {
    uses: ["authorizeConsentForActor"],
    reason: "the signed-in user accepts the Terms of Service",
  },
  [runtime]: { uses: [], reason: "checks an authorization it is given" },
  [`${consents}/domain/domain.ts`]: { uses: [], reason: "checks an authorization it is given" },
};

const namesIn = (text) => (text.match(/\bauthorizeConsentFor\w+/g) ?? []).toSorted();

/** The functions a file imports, and every other place where it names one. */
function readUses(source) {
  const importStatement = /^import\b[^;]*;/gm;
  return {
    imports: namesIn((source.match(importStatement) ?? []).join("\n")),
    uses: namesIn(source.replace(importStatement, "")),
  };
}

/** Files that differ from the list. A file can only reach the functions by naming one of them or their module. */
function findChanges(sources) {
  const files = new Set([...Object.keys(permitted), ...Object.keys(sources)]);
  return [...files].toSorted().filter((file) => {
    if (!Object.hasOwn(sources, file) || !Object.hasOwn(permitted, file)) return true;
    const { uses } = permitted[file];
    const imports = file === declaration ? [] : uses;
    return JSON.stringify(readUses(sources[file])) !== JSON.stringify({ imports, uses });
  });
}

const extensions = ["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"];
const sources = Object.fromEntries(
  execFileSync(
    "git",
    [
      ...["-C", repoRoot, "grep", "-lz", "--untracked", "-E", "authorizeConsentFor|consent-recording-authorization"],
      ...["--", ...extensions.map((extension) => `*.${extension}`), ":(exclude,glob)**/*.test.*"],
    ],
    gitListingOptions({ encoding: "utf8" }),
  )
    .split("\0")
    .filter(Boolean)
    .map((file) => [file, readFileSync(path.join(repoRoot, file), "utf8")]),
);

describe("Consent authorization", () => {
  it("is issued only where it is listed", () => {
    expect(
      findChanges(sources),
      "These files use the authorizeConsentFor... functions differently from the list in this test. " +
        "Check whose Consent the change affects, then update the list with the reason.",
    ).toEqual([]);
  });

  const other = "bounded-contexts/identity/features/users/api/route.ts";
  const from = 'from "../../consents/domain/consent-recording-authorization";\n';

  it.each([
    ["a call in another file", other, `import { authorizeConsentForActor } ${from}authorizeConsentForActor(context);`],
    ["a renamed import", other, `import { authorizeConsentForActor as allow } ${from}allow(context);`],
    ["a namespace import", other, `import * as authorization ${from}authorization[name](context);`],
    ["a dynamic import", other, 'await import("../../consents/domain/consent-recording-authorization");'],
    ["a re-export", other, `export { authorizeConsentForActor as allow } ${from}`],
    [
      "an import into a file that only checks",
      runtime,
      `import { authorizeConsentForActor as allow } ${from}${sources[runtime]}`,
    ],
    ["a second call in a listed file", route, `${sources[route]}\nauthorizeConsentForActor(other);`],
    ["a function handed on instead of called", route, `${sources[route]}\nregister(authorizeConsentForActor);`],
    ["another function in a listed file", route, sources[route]?.replaceAll("ForActor", "ForProvisioning")],
    ["a fourth function", declaration, `${sources[declaration]}\nexport function authorizeConsentForAnyone() {}`],
    ["a listed use that is gone", route, ""],
  ])("reports %s", (_name, file, source) => {
    expect(findChanges({ ...sources, [file]: source })).toEqual([file]);
  });

  it("reports a listed file that is gone", () => {
    const { [route]: _removed, ...rest } = sources;
    expect(findChanges(rest)).toEqual([route]);
  });
});
