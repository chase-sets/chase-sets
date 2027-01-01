import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { gitListingOptions } from "../lib/git-listing.mjs";
import { repoRoot } from "../lib/repo.mjs";

// Identity records or withdraws a Consent only with an authorization from one of the authorizeConsentFor... functions.
// Its arguments decide whose Consent may change, so every use is listed here as written, with its reason.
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
    uses: ["authorizeConsentForSelfRegistration(userId, accountId)"],
    reason: "a registration records the new user's verified Consents",
  },
  "bounded-contexts/identity/features/account-management/api/owners.ts": {
    uses: ["authorizeConsentForActor(context)"],
    reason: "an owner change withdraws the signed-in user's Consent",
  },
  [route]: { uses: ["authorizeConsentForActor(context)"], reason: "the signed-in user withdraws a Consent" },
  [`${consents}/api/agreements-route.ts`]: {
    uses: ["authorizeConsentForActor(context)"],
    reason: "the signed-in person agrees for themselves or an account they may manage",
  },
  [`${consents}/api/terms-route.ts`]: {
    uses: ["authorizeConsentForActor(context)"],
    reason: "the signed-in user accepts the Terms of Service",
  },
  [runtime]: { uses: [], reason: "checks an authorization it is given" },
  [`${consents}/domain/domain.ts`]: { uses: [], reason: "checks an authorization it is given" },
};

/** The functions a file imports, and every other place where it names one of them or their module. */
function readUses(source) {
  // A namespace import stays in the text, because it reaches the functions without naming one.
  const importStatement = /^import (?!\*)[^;]*;/gm;
  const use = /\bauthorizeConsentFor\w*(?:\(\w+(?:, \w+)*\))?|consent-recording-authorization/g;
  return {
    imports: ((source.match(importStatement) ?? []).join("\n").match(/\bauthorizeConsentFor\w*/g) ?? []).toSorted(),
    uses: (source.replace(importStatement, "").match(use) ?? []).toSorted(),
  };
}

/** Files that differ from the list. */
function findChanges(sources) {
  const files = new Set([...Object.keys(permitted), ...Object.keys(sources)]);
  return [...files].toSorted().filter((file) => {
    if (!Object.hasOwn(sources, file) || !Object.hasOwn(permitted, file)) return true;
    const { uses } = permitted[file];
    const imports = file === declaration ? [] : uses.map((use) => use.split("(")[0]);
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
    [
      "another name for a function in a listed file",
      route,
      `${sources[route]}\nconst allow = authorizeConsentForActor;`,
    ],
    ["another subject", route, sources[route]?.replace("ForActor(context)", "ForActor(contextFor(target))")],
    ["a re-export of the whole module", runtime, `${sources[runtime]}\nexport * ${from}`],
    ["a namespace import in a listed file", runtime, `import * as authorization ${from}${sources[runtime]}`],
    ["another function in a listed file", route, sources[route]?.replaceAll("ForActor", "ForProvisioning")],
    ["a fourth function", declaration, `${sources[declaration]}\nexport function authorizeConsentForAnyone() {}`],
    ["a listed use that is gone", route, ""],
  ])("reports %s", (_name, file, source) => {
    expect(findChanges({ ...sources, [file]: source })).toEqual([file]);
  });

  it.each([
    ["moved lines", (source) => source.replaceAll("\n", "\n\n")],
    ["Windows line ends", (source) => source.replaceAll("\n", "\r\n")],
  ])("accepts %s", (_name, change) => {
    expect(
      findChanges(Object.fromEntries(Object.entries(sources).map(([file, source]) => [file, change(source)]))),
    ).toEqual([]);
  });

  it("reports a listed file that is gone", () => {
    const { [route]: _removed, ...rest } = sources;
    expect(findChanges(rest)).toEqual([route]);
  });
});
