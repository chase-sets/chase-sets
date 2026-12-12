import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, extname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "@chase-sets/typescript-compiler-api";
import { parseCLI } from "vitest/node";

/**
 * The single authority for which case runs in which file, which file runs in
 * which execution unit, what each case costs on the hosted DB Profile Tests
 * job, and what each case asserts.
 *
 * Historical `referenceDurationMs` values retain their ceiling-rounded capture
 * durations. New partitions label their estimates explicitly. Enrollment is
 * structural; normal exact-head hosted DB CI supplies product proof.
 *
 * `identity` is a digest of the case's own parsed arguments after its name —
 * its callback and its per-case timeout, if any. It therefore covers every
 * assertion the case makes and every data-profile shape it selects, and it is
 * invariant under pure relocation of the case to another file or execution
 * unit, because nothing about the file, the path, the unit, or the case name
 * feeds the digest.
 */
export const bootstrapDbEnrollmentManifest = Object.freeze({
  "bootstrap-production-reconciliation.db.test.ts": {
    executionUnit: "test:db:2",
    databaseSuffix: "platform_api_bootstrap_production_reconciliation",
    bootBearingCases: "all",
    cases: [
      // Structural enrollment estimates, not captured timing evidence. Hosted DB CI qualifies these cases.
      {
        name: "inline-seed-direct-lease: admin waits for a worker before resetting or advancing",
        referenceDurationMs: 4588,
        identity: "b1a85e70db6d5c19",
      },
      {
        name: "inline-seed-direct-lease: representative sync waits for a projection operation before resetting",
        referenceDurationMs: 1963,
        identity: "61f3672505c0b399",
      },
      {
        name: "inline-seed-direct-lease: all-group drain refuses live same-host reentry until release",
        referenceDurationMs: 1865,
        identity: "2cdc67ed58c39f9e",
      },
      {
        name: "inline-seed-direct-lease: no-groups admin and all-group paths refuse ungrouped runners without writes",
        referenceDurationMs: 919,
        identity: "483bf45fb8a34efa",
      },
      {
        name: "inline-seed-direct-lease: admin miss times out and never acquires after the holder later expires",
        referenceDurationMs: 5486,
        identity: "670382f4a2d1eda3",
      },
      {
        name: "inline-seed-direct-lease: representative timeout awaits late acquisition and exact-token cleanup",
        referenceDurationMs: 695,
        identity: "2a75c82440884118",
      },
      {
        name: "inline-seed-direct-lease: admin renewal loss rolls back reset and releases only its exact token",
        referenceDurationMs: 740,
        identity: "5a86a4367c7afdc4",
      },
      {
        name: "inline-seed-direct-lease: all-group renewal loss rolls back drain and preserves the successor lease",
        referenceDurationMs: 620,
        identity: "7a9fd1c1ccb397e8",
      },
      {
        name: "payout-fee-console-and-resolve bootstraps every whitelisted value in the production landing profile",
        referenceDurationMs: 11569,
        identity: "5fdb2c0f5f9da735",
      },
      {
        name: "reconciles a queued active public bootstrap after its predecessor fails with partial Commercial Terms history",
        referenceDurationMs: 23377,
        identity: "94ce72ab08826c62",
      },
      {
        name: "serializes two concurrent full production-like API host bootstraps with a database advisory lock",
        referenceDurationMs: 22397,
        identity: "6d1a3765438bca21",
      },
      {
        name: "limits and reconciles every production-like seed context against current-code state",
        referenceDurationMs: 30029,
        identity: "727db2f4716f86e3",
      },
      {
        name: "upgrades legacy published Display Templates through the not-empty Catalog reconciliation path",
        referenceDurationMs: 32273,
        identity: "b7f1f122ca7b219f",
      },
      {
        name: "proves the reviewed projection guard fails at User, then resumes a full retained Identity seed",
        referenceDurationMs: 1858,
        identity: "90b195ccf8bfe4d8",
      },
      {
        name: "keeps every representative Identity creation event count stable on an ordinary day-after bootstrap",
        referenceDurationMs: 1838,
        identity: "5faa4bae78495bc7",
      },
      {
        name: "rejects a conflicting retained representative Account profile with actionable detail",
        referenceDurationMs: 772,
        identity: "22153693f009807d",
      },
      {
        name: "rejects a conflicting retained representative User profile with actionable detail",
        referenceDurationMs: 2930,
        identity: "d76b1ce3679034a0",
      },
      {
        name: "rejects a conflicting retained representative Shipping Address profile with actionable detail",
        referenceDurationMs: 1520,
        identity: "de799f65824dcee1",
      },
      {
        name: "publishes the existing 85-Product bootstrap profile atomically through context and replaces all six consumer tables",
        referenceDurationMs: 118369,
        identity: "fc9c67744e82c259",
      },
      {
        name: "resumes the real representative commerce command after offer acceptance without duplicate creation events",
        referenceDurationMs: 58342,
        identity: "f9e31ed90041d384",
      },
    ],
  },
  "authoritative-seed-resume-core.db.test.ts": {
    executionUnit: "test:db:3",
    databaseSuffix: "platform_api_authoritative_seed_resume_core",
    bootBearingCases: [
      "retained-state phase one: completes the first scenario-seed boot and proves all three same-boot repeats append nothing",
      "retained-state phase two: proves ordinary boot two appends nothing on the retained phase-one database",
      "does not re-author Settlement while its payout projection lags the stream",
    ],
    cases: [
      {
        name: "derives the exact active and source-only seed universe for every host profile",
        referenceDurationMs: 422,
        identity: "d81e26884f288aba",
      },
      {
        name: "retained-state phase one: completes the first scenario-seed boot and proves all three same-boot repeats append nothing",
        referenceDurationMs: 64213,
        identity: "9e25aef167dc384f",
      },
      {
        name: "retained-state phase two: proves ordinary boot two appends nothing on the retained phase-one database",
        referenceDurationMs: 24065,
        identity: "b8a98c6398a79ad2",
      },
      {
        name: "does not re-author Settlement while its payout projection lags the stream",
        referenceDurationMs: 64151,
        identity: "7be95cff42705d0f",
      },
    ],
  },
  "authoritative-seed-resume-reconciliation.db.test.ts": {
    executionUnit: "test:db:2",
    databaseSuffix: "platform_api_authoritative_seed_resume_reconciliation",
    bootBearingCases: [
      "reconciles every inspecting scenario-seed context to its frozen identity corpus and active state",
      "resumes every converted context after its UNLOGGED guard projections are truncated",
      "accepts a seeded resolution after the real deadline sweep advances it to closed",
    ],
    cases: [
      {
        name: "reconciles every inspecting scenario-seed context to its frozen identity corpus and active state",
        referenceDurationMs: 109119,
        identity: "1b443164687508bd",
      },
      {
        name: "enumerates stream-sourced seed-state coverage from the runtime mount list",
        referenceDurationMs: 1707,
        identity: "944a32d056bf4f61",
      },
      {
        name: "resumes every converted context after its UNLOGGED guard projections are truncated",
        referenceDurationMs: 117420,
        identity: "97c0a8c137819d55",
      },
      {
        name: "accepts a seeded resolution after the real deadline sweep advances it to closed",
        referenceDurationMs: 107080,
        identity: "0efa7d5e61dc8603",
      },
    ],
  },
  "connector-mount-gate-isolation.db.test.ts": {
    executionUnit: "test:db:1",
    databaseSuffix: "connector_composed_7993",
    bootBearingCases: "all",
    cases: [
      {
        name: "connector-context-free-bound-settlement: real composed route/Postgres atomicity at success",
        referenceDurationMs: 2366,
        identity: "8e6da445d63de885",
      },
      {
        name: "connector-context-free-bound-settlement: real composed route/Postgres atomicity at run-append",
        referenceDurationMs: 2092,
        identity: "dc78ebf502f34d74",
      },
      {
        name: "connector-context-free-bound-settlement: real composed route/Postgres atomicity at projection",
        referenceDurationMs: 2152,
        identity: "ec452b4eda143648",
      },
      {
        name: "connector-context-free-bound-settlement: real composed route/Postgres atomicity at receipt",
        referenceDurationMs: 2574,
        identity: "2c16372bc3e4e36b",
      },
      {
        name: "connector-context-free-bound-settlement: real composed route/Postgres atomicity at missing-origin",
        referenceDurationMs: 4224,
        identity: "a78a2edc4b5ba59c",
      },
      {
        name: "connector-heartbeat-pause-composed: registration and pairing deny principal substitution; a missed poll opens one fenced hold",
        // Former 2655 ms case plus 4000 ms estimated for the liveness checks, with the same boot.
        referenceDurationMs: 6655,
        identity: "d3292252671d8b4b",
      },
      {
        name: "connector-feed-audit-completeness: one safe row per success/refusal, verified identities only",
        referenceDurationMs: 1779,
        identity: "1c52c83b94b7148c",
      },
      {
        name: "classifies raw exceptions without leaking their sentinel into responses, audit, logs or events",
        referenceDurationMs: 2147,
        identity: "c32e8f3114e13a9f",
      },
      {
        name: "audits every OAuth refusal and malformed transport once with unresolved identity",
        referenceDurationMs: 2110,
        identity: "f4325e300b6b29b5",
      },
      {
        name: "audits detail, unpair, repeat cleanup and refused authorize/revoke without trusting route identity",
        referenceDurationMs: 1853,
        identity: "f239ff43a5fed707",
      },
    ],
  },
  "bootstrap-lock-contention.db.test.ts": {
    executionUnit: "test:db:3",
    databaseSuffix: "platform_api_bootstrap_lock_contention",
    bootBearingCases: "all",
    cases: [
      {
        name: "pins the existing namespace and auth database across profiles and releases",
        referenceDurationMs: 240,
        identity: "ad976356b2912639",
      },
      {
        name: "standalone seeds acquire L, while caller-held seeds never acquire or release it twice",
        referenceDurationMs: 588,
        identity: "b48e834f7351386f",
      },
      {
        name: "real bootstrap holds L through every admin phase and a killed bootstrap frees L",
        referenceDurationMs: 37279,
        identity: "fdca859603f42881",
      },
      {
        name: "recovers when bootstrap-touched table locks release within the retry budget",
        referenceDurationMs: 2055,
        identity: "bf6e839e420caad8",
      },
      {
        name: "fails closed when bootstrap-touched table locks exhaust the retry budget",
        referenceDurationMs: 1194,
        identity: "d18b9e8333f5c0e7",
      },
      {
        name: "isolates partition databases and bootstrap advisory locks",
        referenceDurationMs: 2013,
        identity: "c31f3a59baae1188",
      },
    ],
  },
  "seed-command-full-pools.db.test.ts": {
    executionUnit: "test:db:1",
    databaseSuffix: "platform_api_seed_command_full_pools",
    bootBearingCases: "all",
    cases: [
      {
        name: "completes representative commerce seeds, projections, fan-outs and post-state",
        referenceDurationMs: 27984,
        identity: "82a36472c9bb9213",
      },
      {
        name: "completes admin-QA fixtures and retains their seeded identity post-state",
        referenceDurationMs: 13664,
        identity: "9e7b99abfd2756ab",
      },
    ],
  },
  "bootstrap-scenario.db.test.ts": {
    executionUnit: "test:db:1",
    databaseSuffix: "platform_api_bootstrap_scenario",
    bootBearingCases: "all",
    cases: [
      {
        name: "exposes the Offer payment consent policy in the console without enabling enforcement on revision",
        referenceDurationMs: 12_000, // Enrollment estimate; hosted DB CI qualifies the case.
        identity: "7c0a8c061ac47f5e",
      },
      {
        name: "boots with context-owned pools and replays cross-context projections",
        referenceDurationMs: 95835,
        identity: "a8d0c5cb21c9870d",
      },
      {
        name: "revokes agent-owned saved instruments through the composed OAuth route with a valid audit context",
        referenceDurationMs: 2035,
        identity: "d4f92c858dc82bee",
      },
      {
        name: "records context schema migrations once during concurrent bootstrap",
        referenceDurationMs: 1741,
        identity: "ae585f1b25efe00a",
      },
    ],
  },
  "catalog-seed-aggregate-state.db.test.ts": {
    executionUnit: "test:db:1",
    databaseSuffix: "platform_api_catalog_seed_aggregate_state",
    bootBearingCases: "all",
    cases: [
      {
        name: "reconciles all required aggregates for a clean scenario-seed-only module seed",
        referenceDurationMs: 11690,
        identity: "c749fe673131aada",
      },
      {
        name: "does not re-author unchanged Product Measures facts on scenario-seed repeat",
        referenceDurationMs: 20591,
        identity: "119d53278b4453d7",
      },
      {
        name: "NC-1 resumes an undrained Dimension seed without duplicate creation",
        referenceDurationMs: 14221,
        identity: "ddeee7bac7384389",
      },
      {
        name: "NC-2 resumes a Component committed at created version one across two ordinary boots",
        referenceDurationMs: 16048,
        identity: "d6b487fe4780b81f",
      },
      {
        name: "NC-3 restores lagging projections without re-authoring active aggregates",
        referenceDurationMs: 6448,
        identity: "5370dfdb151548b6",
      },
      {
        name: "rebuilds lost Catalog Item projections from retained streams without appending item events",
        referenceDurationMs: 21267,
        identity: "f7c024ac13659525",
      },
      {
        name: "NC-4 ignores populated containers when required aggregates have zero events",
        referenceDurationMs: 16661,
        identity: "31ea7ebe99c1ec04",
      },
      {
        name: "NC-5a repairs a draft partial aggregate rather than skipping it",
        referenceDurationMs: 11602,
        identity: "da4c8d1fc71a5c6b",
      },
      {
        name: "NC-5b rejects conflicting retained identity metadata on both boots",
        referenceDurationMs: 2669,
        identity: "220cd5f763d298b2",
      },
      {
        name: "NC-5c rejects a terminal retained aggregate on both boots",
        referenceDurationMs: 9647,
        identity: "547ba56539985bfc",
      },
    ],
  },
  "bootstrap-shared-seed-command.db.test.ts": {
    executionUnit: "test:db:4",
    databaseSuffix: "platform_api_bootstrap_shared_seed_command",
    bootBearingCases: "all",
    cases: [
      {
        name: "boots every non-production profile on one shared max-one seed command pool",
        referenceDurationMs: 80801,
        identity: "f92a3b265dc5393c",
      },
    ],
  },
  "inventory-seed-resume.db.test.ts": {
    executionUnit: "test:db:3",
    databaseSuffix: "platform_api_inventory_seed_resume",
    bootBearingCases: "all",
    cases: [
      {
        name: "reseeds inventory after its truncated UNLOGGED projections without duplicate creation",
        referenceDurationMs: 22276,
        identity: "0b053db039f00b7d",
      },
      {
        name: "appends events only on the first of three same-boot inventory and checkout seed invocations",
        referenceDurationMs: 22508,
        identity: "9f9a50a07958feca",
      },
      {
        name: "resumes inventory after only its first storage-location create commits",
        referenceDurationMs: 22771,
        identity: "0d059da8303ae139",
      },
      {
        name: "resumes an archived storage location committed before its archive step",
        referenceDurationMs: 24214,
        identity: "2f1e5800d580e926",
      },
      {
        name: "resumes a checkout cart holding only one of its two seeded lines",
        referenceDurationMs: 26678,
        identity: "6dd2f79404be0d62",
      },
      {
        name: "fails closed on conflicting retained inventory identity metadata",
        referenceDurationMs: 20646,
        identity: "c54552620ac0570c",
      },
      {
        name: "fails closed on a terminal retained inventory aggregate",
        referenceDurationMs: 21065,
        identity: "5883b8dd80d4e395",
      },
      {
        name: "keeps ordinary duplicate-create rejection unchanged for non-seed commands",
        referenceDurationMs: 18703,
        identity: "35debe29ef133878",
      },
    ],
  },
  "catalog-seed-interruption-resume.db.test.ts": {
    executionUnit: "test:db:2",
    databaseSuffix: "platform_api_catalog_seed_interruption_resume",
    bootBearingCases: "all",
    cases: [
      {
        name: "resumes after Dimensions under scenario-seed and production-like profiles",
        referenceDurationMs: 24734,
        identity: "b006b495c2b4a662",
      },
      {
        name: "resumes after Fields under scenario-seed and production-like profiles",
        referenceDurationMs: 26858,
        identity: "13b82872bb3ba0b8",
      },
      {
        name: "resumes after Reference Data under scenario-seed and production-like profiles",
        referenceDurationMs: 22860,
        identity: "3cfe7d19f03127f2",
      },
      {
        name: "resumes after Components under scenario-seed and production-like profiles",
        referenceDurationMs: 22207,
        identity: "7ef841ec166b46d3",
      },
      {
        name: "resumes after Blueprints under scenario-seed and production-like profiles",
        referenceDurationMs: 26625,
        identity: "9a1c524b0483b012",
      },
      {
        name: "resumes after the final Category under scenario-seed and production-like profiles",
        referenceDurationMs: 21294,
        identity: "cb5ecec3a418a82a",
      },
      {
        name: "resumes mid catalog.component.created under scenario-seed and production-like profiles",
        referenceDurationMs: 22664,
        identity: "ea939096e104ab7e",
      },
      {
        name: "keeps the required aggregate set equal to the base aggregate streams authored by the seed",
        referenceDurationMs: 14147,
        identity: "2be8f4782fdbd9eb",
      },
      {
        name: "preserves duplicate CreateDimension rejection through the non-seed command handler",
        referenceDurationMs: 11205,
        identity: "b21990765232df57",
      },
    ],
  },
  "authoritative-seed-resume-recovery.db.test.ts": {
    executionUnit: "test:db:3",
    databaseSuffix: "platform_api_authoritative_seed_resume_recovery",
    bootBearingCases: "all",
    cases: [
      {
        name: "keeps a cancelled resolution-bearing seed request incomplete and does not silently repair it",
        referenceDurationMs: 94694,
        identity: "3bd5ce2166de99ce",
      },
      {
        name: "recreates only a missing review-eligible payment after a sibling payment has completed",
        referenceDurationMs: 93961,
        identity: "397256a962666c96",
      },
    ],
  },
  "settlement-label-postage-deferral.db.test.ts": {
    executionUnit: "test:db:4",
    databaseSuffix: "platform_api_settlement_postage_deferral",
    bootBearingCases: "all",
    cases: [
      {
        name: "retains fresh full-drain source history through true-mode re-entry and reconciliation until worker activation",
        referenceDurationMs: 128675,
        identity: "38773b537b7dab08",
      },
    ],
  },
});

export const bootstrapDbExecutionUnitBootBearingCaseCeilings = Object.freeze({
  "test:db:1": 26,
  "test:db:2": 32,
  "test:db:3": 19,
  "test:db:4": 2,
});

// Capacity for the current 77 boots plus one case in the next file. The timing
// model still has to fit; a boot slot alone says nothing about hosted duration.
const minimumBootBearingCapacity = 78;

/**
 * Historical timing inputs, provenance, and residuals remain in the
 * bootstrap-db-capture fixture named by referenceRunId. Newly enrolled
 * partitions label reference estimates rather than claiming measured duration.
 * File/unit fixed costs use ceil(max(0, observed residuals)), including zero
 * only when every measured residual at that level is nonpositive.
 * Historical captures remain immutable; normal exact-head DB CI owns qualification.
 */
export const bootstrapDbScheduleModel = Object.freeze({
  referenceRunId: 44915048546,
  referenceJobId: 136878756994,
  referenceJobName: "Diagnostic API Bootstrap Measurement Only",
  referenceHeadSha: "4bd8e5165e3df2990b97f7dc0f5a27d2ce5fa2d6",
  referenceEvent: "push",
  maxWorkersPerExecutionUnit: 3,
  testFileFixedCostMs: 4996,
  executionUnitFixedCostMs: 142849,
  jobOverheadMs: 49747,
  // 90% of platform-pr.yml --command-timeout-ms=600000 and the API DB job's timeout-minutes: 30, respectively.
  executionUnitCeilingMs: 540000,
  aggregateCeilingMs: 1620000,
  maximumCaseReferenceDurationMs: 600000,
  maximumScheduledFileCount: 13,
  maximumEnumeratedUnitCount: 4,
});

// These entries contribute to unit residuals, not the manifested bootstrap
// case schedule. Membership and provenance must be re-frozen together with the
// model after measurement; discovery never expands this workload. The accepted
// capture binding is not hosted qualification of the shipping topology.
export const platformApiNonBootstrapDbCensus = Object.freeze({
  referenceRunId: 44915048546,
  referenceJobId: 136878756994,
  entries: {
    "__tests__/listing-channel-activation-composition.db.test.ts": "test:db:1",
    "__tests__/operator-session/operator-session-grant-mint.db.test.ts": "test:db:2",
    "__tests__/operator-session/operator-session-grant-scope.db.test.ts": "test:db:2",
    "__tests__/operator-session/operator-session-push.db.test.ts": "test:db:2",
    "__tests__/owner-predicate-enrollment.db.test.ts": "test:db:1",
    "__tests__/seed-command-catalog.db.test.ts": "test:db:2",
  },
});

export const platformApiProductDbProofCensus = platformApiNonBootstrapDbCensus;

const dbPartitionScriptNamePattern = /^test:db:\d+$/;
/**
 * The selector hosted CI runs this workspace's DB profile under, and the exact
 * selection semantics `scripts/run-workspaces.mjs` applies to it: every package
 * script whose name starts with `test:db:` and whose command is a string, in
 * numeric name order. The guard derives its observed execution units from that
 * same selection rather than from the manifest, so a script CI executes cannot
 * be absent from the schedule just because nothing declares it.
 */
const dbTestScriptSelector = "test:db*";
const dbTestScriptSelectorPrefix = "test:db:";

function compareExecutionUnitNames(left, right) {
  return left.localeCompare(right, "en", { numeric: true });
}

function selectedDbPartitionScripts(packageScripts) {
  return Object.entries(packageScripts)
    .filter(([name, command]) => name.startsWith(dbTestScriptSelectorPrefix) && typeof command === "string")
    .sort(([left], [right]) => compareExecutionUnitNames(left, right));
}
const listenerMethodNames = new Set(["listen", "serve"]);
const bootstrapHarnessModuleBaseName = "bootstrap-db-test-support";
const bootstrapHarnessFactoryName = "createPlatformApiBootstrapTestHarness";
const caseIdentityDigestLength = 16;
const caseIdentityPattern = /^[0-9a-f]{16}$/;
const scriptKinds = new Map([
  [".js", ts.ScriptKind.JS],
  [".jsx", ts.ScriptKind.JSX],
  [".mjs", ts.ScriptKind.JS],
  [".mts", ts.ScriptKind.TS],
  [".ts", ts.ScriptKind.TS],
  [".tsx", ts.ScriptKind.TSX],
]);

const textBearingSyntaxKinds = new Set([
  ts.SyntaxKind.Identifier,
  ts.SyntaxKind.PrivateIdentifier,
  ts.SyntaxKind.StringLiteral,
  ts.SyntaxKind.NoSubstitutionTemplateLiteral,
  ts.SyntaxKind.TemplateHead,
  ts.SyntaxKind.TemplateMiddle,
  ts.SyntaxKind.TemplateTail,
  ts.SyntaxKind.NumericLiteral,
  ts.SyntaxKind.BigIntLiteral,
  ts.SyntaxKind.RegularExpressionLiteral,
  ts.SyntaxKind.JsxText,
]);

function sourceFileFor(filePath, source) {
  return ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    true,
    scriptKinds.get(extname(filePath)) ?? ts.ScriptKind.TS,
  );
}

function lineAndColumn(sourceFile, node) {
  const start = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  return `${sourceFile.fileName}:${start.line + 1}:${start.character + 1}`;
}

function callRootIdentifier(expression) {
  let current = expression;
  while (
    ts.isPropertyAccessExpression(current) ||
    ts.isElementAccessExpression(current) ||
    ts.isCallExpression(current)
  ) {
    current = current.expression;
  }
  return ts.isIdentifier(current) ? current.text : null;
}

function calledMethodName(expression) {
  if (ts.isPropertyAccessExpression(expression)) {
    return expression.name.text;
  }
  if (ts.isElementAccessExpression(expression) && expression.argumentExpression) {
    const argument = expression.argumentExpression;
    return ts.isStringLiteralLike(argument) ? argument.text : null;
  }
  return ts.isIdentifier(expression) ? expression.text : null;
}

function collectListenerAliases(sourceFile) {
  const aliases = new Set(listenerMethodNames);

  function visit(node) {
    if (ts.isImportSpecifier(node)) {
      const importedName = node.propertyName?.text ?? node.name.text;
      if (listenerMethodNames.has(importedName)) {
        aliases.add(node.name.text);
      }
    }

    if (ts.isBindingElement(node)) {
      const propertyName =
        node.propertyName && (ts.isIdentifier(node.propertyName) || ts.isStringLiteralLike(node.propertyName))
          ? node.propertyName.text
          : null;
      if (propertyName && listenerMethodNames.has(propertyName) && ts.isIdentifier(node.name)) {
        aliases.add(node.name.text);
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return aliases;
}

/**
 * The per-case semantic identity.
 *
 * The input is selected by parsed code shape: everything the case declaration
 * passes after its name — its callback and, when present, its per-case timeout.
 * The case name itself is deliberately excluded, so the digest cannot degrade
 * into a hash of the name, the file, or the execution unit; two byte-identical
 * bodies under different names produce the same value, and a case moved between
 * files produces an unchanged one.
 *
 * The serialization walks the syntax tree and emits each node's syntax-kind
 * name plus, for the nodes that carry one, its literal or identifier text. No
 * position, trivia, comment, file name, or source offset takes part, so the
 * value survives reindentation but not a changed assertion, a changed matcher,
 * a changed profile selection, or a changed timeout.
 */
function deriveBootstrapDbCaseIdentity(caseCallNode) {
  const tokens = [];

  function walk(node) {
    tokens.push(ts.SyntaxKind[node.kind] ?? String(node.kind));
    if (textBearingSyntaxKinds.has(node.kind) && typeof node.text === "string") {
      tokens.push(`=${node.text}`);
    }
    tokens.push("(");
    ts.forEachChild(node, walk);
    tokens.push(")");
  }

  for (const argument of caseCallNode.arguments.slice(1)) {
    walk(argument);
  }

  return createHash("sha256").update(tokens.join(" "), "utf8").digest("hex").slice(0, caseIdentityDigestLength);
}

function collectCaseDeclarations(sourceFile) {
  const cases = [];
  const violations = [];

  function visit(node) {
    if (ts.isCallExpression(node) && callRootIdentifier(node.expression) === "it") {
      const nameNode = node.arguments[0];
      if (!nameNode || !ts.isStringLiteralLike(nameNode)) {
        violations.push(`${lineAndColumn(sourceFile, node)} bootstrap case name must be a string literal`);
      } else {
        cases.push({
          name: nameNode.text,
          identity: deriveBootstrapDbCaseIdentity(node),
          location: lineAndColumn(sourceFile, node),
        });
      }

      if (!ts.isIdentifier(node.expression)) {
        violations.push(`${lineAndColumn(sourceFile, node)} bootstrap cases cannot use it modifiers`);
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return { cases, violations };
}

/**
 * The public form of the per-case identity derivation: every case a source
 * declares, with the value the manifest must freeze for it. Callers pass source
 * text rather than a syntax node so the digest has exactly one definition and
 * no consumer can drift its own copy.
 */
export function deriveBootstrapDbCaseIdentities(fileName, source) {
  return collectCaseDeclarations(sourceFileFor(fileName, source)).cases.map(({ name, identity }) => ({
    name,
    identity,
  }));
}

function inspectSource(filePath, source, expectedPartition) {
  const sourceFile = sourceFileFor(filePath, source);
  const listenerAliases = collectListenerAliases(sourceFile);
  const { cases, violations: caseViolations } = collectCaseDeclarations(sourceFile);
  const suffixes = [];
  const localImports = [];
  const violations = [...caseViolations];

  function visit(node) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      if (node.moduleSpecifier.text.startsWith(".")) {
        localImports.push(node.moduleSpecifier.text);
      }
    }

    if (ts.isCallExpression(node)) {
      const rootIdentifier = callRootIdentifier(node.expression);
      if (rootIdentifier === bootstrapHarnessFactoryName) {
        const suffixNode = node.arguments[0];
        if (!suffixNode || !ts.isStringLiteralLike(suffixNode)) {
          violations.push(`${lineAndColumn(sourceFile, node)} database suffix must be a string literal`);
        } else {
          suffixes.push({ suffix: suffixNode.text, location: lineAndColumn(sourceFile, node) });
        }
      }

      const methodName = calledMethodName(node.expression);
      if ((methodName && listenerMethodNames.has(methodName)) || (methodName && listenerAliases.has(methodName))) {
        violations.push(`${lineAndColumn(sourceFile, node)} listener start '${methodName}(...)' is forbidden`);
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);

  if (expectedPartition) {
    if (suffixes.length !== 1) {
      violations.push(`${filePath} must declare exactly one bootstrap database suffix; found ${suffixes.length}`);
    } else if (suffixes[0].suffix !== expectedPartition.databaseSuffix) {
      violations.push(
        `${suffixes[0].location} database suffix '${suffixes[0].suffix}' must be '${expectedPartition.databaseSuffix}'`,
      );
    }
  }

  return { cases, localImports, violations };
}

function resolveLocalTestImport(importerPath, specifier, testDirectory) {
  const unresolved = resolve(dirname(importerPath), specifier);
  const candidates = extname(unresolved)
    ? [unresolved]
    : [
        `${unresolved}.ts`,
        `${unresolved}.tsx`,
        `${unresolved}.mts`,
        `${unresolved}.mjs`,
        `${unresolved}.js`,
        resolve(unresolved, "index.ts"),
        resolve(unresolved, "index.mjs"),
      ];
  const testRelative = (candidate) => relative(testDirectory, candidate);
  return candidates.find(
    (candidate) =>
      existsSync(candidate) && !testRelative(candidate).startsWith("..") && !isAbsolute(testRelative(candidate)),
  );
}

function readVitestInvocation(command, scriptName, violations) {
  const invocations = command.split(/\s*&&\s*/).filter((part) => /^vitest\s/.test(part.trim()));
  if (invocations.length !== 1) {
    violations.push(`${scriptName} must contain exactly one Vitest invocation`);
    return { filter: [], options: {} };
  }
  try {
    return parseCLI(invocations[0].trim());
  } catch (error) {
    violations.push(`${scriptName} has an unreadable Vitest invocation: ${error.message}`);
    return { filter: [], options: {} };
  }
}

// ---------------------------------------------------------------------------
// Executable discovery: which files the workspace's own vitest configuration
// treats as test entries, and which of those stand up a bootstrap database.
// ---------------------------------------------------------------------------

function globToRegExp(glob) {
  let pattern = "";
  for (let index = 0; index < glob.length; index += 1) {
    const character = glob[index];
    if (character === "*") {
      if (glob[index + 1] === "*") {
        const skipsSeparator = glob[index + 2] === "/";
        pattern += skipsSeparator ? "(?:.*/)?" : ".*";
        index += skipsSeparator ? 2 : 1;
        continue;
      }
      pattern += "[^/]*";
      continue;
    }
    if (character === "?") {
      pattern += "[^/]";
      continue;
    }
    pattern += character.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${pattern}$`);
}

/**
 * Reads the workspace's vitest `include` globs out of its own configuration so
 * the guard's notion of "a file the runner will execute" is the runner's, not a
 * filename convention restated here. A missing or unreadable `include` is a
 * fail-closed condition rather than a fallback to a hard-coded pattern.
 */
function readVitestIncludeGlobs(root) {
  const configPath = resolve(root, "vitest.config.ts");
  if (!existsSync(configPath)) {
    return { globs: [], violation: `${configPath} is required to derive the executable test-entry set` };
  }

  const sourceFile = sourceFileFor(configPath, readFileSync(configPath, "utf8"));
  const globs = [];
  const excludes = [];
  function visit(node) {
    if (
      ts.isPropertyAssignment(node) &&
      (ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name)) &&
      ["include", "exclude"].includes(node.name.text) &&
      ts.isArrayLiteralExpression(node.initializer)
    ) {
      for (const element of node.initializer.elements) {
        if (ts.isStringLiteralLike(element)) (node.name.text === "include" ? globs : excludes).push(element.text);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);

  if (globs.length === 0) {
    return { globs: [], violation: `${configPath} declares no vitest include globs to derive test entries from` };
  }
  return { globs, excludes, violation: null };
}

function collectSourceFilesUnder(directory) {
  const found = [];
  if (!existsSync(directory)) return found;
  for (const entry of readdirSync(directory)) {
    const entryPath = resolve(directory, entry);
    if (statSync(entryPath).isDirectory()) {
      found.push(...collectSourceFilesUnder(entryPath));
      continue;
    }
    if (scriptKinds.has(extname(entryPath))) found.push(entryPath);
  }
  return found;
}

function importsBootstrapHarness(filePath, root, cache) {
  const pending = [filePath];
  const visited = new Set();
  while (pending.length) {
    const next = pending.pop();
    if (visited.has(next)) continue;
    visited.add(next);
    for (const imported of localDbFacts(next, root, cache).imports) {
      if (imported.split(/[\\/]/).at(-1)?.startsWith(bootstrapHarnessModuleBaseName)) return true;
      pending.push(imported);
    }
  }
  return false;
}

function accessName(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
    return node.argumentExpression.text;
  }
  return null;
}

function localDbFacts(filePath, root, cache) {
  if (cache.has(filePath)) return cache.get(filePath);
  const sourceFile = sourceFileFor(filePath, readFileSync(filePath, "utf8"));
  const imports = [];
  let readsDatabaseUrl = false;
  function visit(node) {
    if (
      accessName(node) === "TEST_DATABASE_URL" &&
      accessName(node.expression) === "env" &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === "process" &&
      !(
        ts.isBinaryExpression(node.parent) &&
        node.parent.left === node &&
        node.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
      )
    ) {
      readsDatabaseUrl = true;
    }
    let specifier;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) specifier = node.moduleSpecifier;
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      specifier = node.arguments[0];
    }
    if (specifier && ts.isStringLiteralLike(specifier) && specifier.text.startsWith(".")) {
      const imported = resolveLocalTestImport(filePath, specifier.text, root);
      if (imported) imports.push(imported);
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  const facts = { readsDatabaseUrl, imports };
  cache.set(filePath, facts);
  return facts;
}

function reachesDatabaseUrl(filePath, root, cache) {
  const pending = [filePath];
  const visited = new Set();
  while (pending.length) {
    const next = pending.pop();
    if (visited.has(next)) continue;
    visited.add(next);
    const facts = localDbFacts(next, root, cache);
    if (facts.readsDatabaseUrl) return true;
    pending.push(...facts.imports);
  }
  return false;
}

export function derivePlatformApiDbTestCensus({ platformApiRoot } = {}) {
  const root = platformApiRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const testDirectory = resolve(root, "__tests__");
  const { globs, violation } = readVitestIncludeGlobs(root);
  const violations = violation ? [violation] : [];
  const patterns = globs.map(globToRegExp);
  const entries = [];
  const bootstrapEntries = [];
  const dbEntries = [];
  const suffixEntries = [];
  const dbCache = new Map();
  for (const filePath of collectSourceFilesUnder(testDirectory).sort()) {
    const entry = relative(root, filePath).replaceAll("\\", "/");
    if (!patterns.some((pattern) => pattern.test(entry))) continue;
    entries.push(entry);
    const bootstrap = importsBootstrapHarness(filePath, root, dbCache);
    const db = bootstrap || reachesDatabaseUrl(filePath, root, dbCache);
    if (bootstrap) bootstrapEntries.push(entry);
    if (db) dbEntries.push(entry);
    const suffix = entry.endsWith(".db.test.ts");
    if (suffix) suffixEntries.push(entry);
    if (db !== suffix) {
      violations.push(`${entry} DB census disagrees with *.db.test.ts suffix (code-shaped DB entry: ${db})`);
    }
  }
  return { entries, bootstrapEntries, dbEntries, suffixEntries, violations };
}

// ---------------------------------------------------------------------------
// The schedule model.
// ---------------------------------------------------------------------------

/**
 * The worst makespan any list schedule of `durationsMs` can produce on
 * `workerCount` workers: each file in turn goes to the least-loaded worker, and
 * the model takes the maximum over every possible file order. For each possible
 * final file, maximize the least worker load over partitions of the other files.
 * A maximum-minimum partition is list-schedulable: choose one minimizing squared
 * loads; moving a job from a larger load to the least load cannot improve it,
 * so every worker's last job starts at or below the least final load. Interleave
 * those worker lists at their least loads, then append the chosen final file.
 */
function worstCaseListScheduleMs(durationsMs, workerCount) {
  if (durationsMs.length === 0) return 0;
  if (durationsMs.length <= workerCount) return Math.max(...durationsMs);
  // Refused references and file sets are still projected. Preserve those values
  // outside the nonnegative safe-integer domain, including its total, or 16 files.
  if (
    durationsMs.length > 16 ||
    durationsMs.some((duration) => !Number.isSafeInteger(duration) || duration < 0) ||
    !Number.isSafeInteger(durationsMs.reduce((sum, duration) => sum + duration, 0))
  ) {
    const complete = (1 << durationsMs.length) - 1;
    const memo = new Map();
    function walk(placed, loads) {
      if (placed === complete) return Math.max(...loads);
      const key = `${placed}|${loads.join(",")}`;
      const cached = memo.get(key);
      if (cached !== undefined) return cached;
      let worst = 0;
      const considered = new Set();
      for (let index = 0; index < durationsMs.length; index += 1) {
        if (placed & (1 << index) || considered.has(durationsMs[index])) continue;
        considered.add(durationsMs[index]);
        const next = [...loads];
        next[0] += durationsMs[index];
        next.sort((left, right) => left - right);
        worst = Math.max(worst, walk(placed | (1 << index), next));
      }
      memo.set(key, worst);
      return worst;
    }
    return walk(0, new Array(workerCount).fill(0));
  }
  if (workerCount === 1) return durationsMs.reduce((sum, duration) => sum + duration, 0);

  const complete = (1 << durationsMs.length) - 1;
  const sums = new Float64Array(complete + 1);
  const counts = new Uint8Array(complete + 1);
  for (let mask = 1; mask <= complete; mask += 1) {
    const bit = mask & -mask;
    sums[mask] = sums[mask ^ bit] + durationsMs[31 - Math.clz32(bit)];
    counts[mask] = counts[mask ^ bit] + 1;
  }
  const memo = Array.from({ length: workerCount + 1 }, () => new Map());

  function greatestLeastLoad(mask, workers) {
    if (workers === 1) return sums[mask];
    if (counts[mask] < workers) return 0;
    const cached = memo[workers].get(mask);
    if (cached !== undefined) return cached;
    let best = 0;
    const upper = Math.floor(sums[mask] / workers);
    const first = mask & -mask;
    // Anchor one block to its first file to remove worker-label permutations.
    for (let block = mask; block > 0; block = (block - 1) & mask) {
      if (!(block & first)) continue;
      const rest = mask ^ block;
      if (counts[rest] < workers - 1 || sums[block] <= best || Math.floor(sums[rest] / (workers - 1)) <= best) continue;
      best = Math.max(best, Math.min(sums[block], greatestLeastLoad(rest, workers - 1)));
      if (best === upper) break;
    }
    memo[workers].set(mask, best);
    return best;
  }

  let worst = 0;
  for (let index = 0; index < durationsMs.length; index += 1) {
    const rest = complete ^ (1 << index);
    if (durationsMs[index] + Math.floor(sums[rest] / workerCount) <= worst) continue;
    worst = Math.max(worst, durationsMs[index] + greatestLeastLoad(rest, workerCount));
  }
  return worst;
}

function executionUnitMakespanMs(fileDurationsMs, model) {
  if (fileDurationsMs.length === 0) return 0;
  return worstCaseListScheduleMs(fileDurationsMs, model.maxWorkersPerExecutionUnit) + model.executionUnitFixedCostMs;
}

/**
 * Every canonical partition of `length` items into exactly `blockCount`
 * non-empty blocks, as restricted-growth strings. Canonical form fixes the
 * enumeration order and removes unit-label permutations, so the first feasible
 * assignment found is a declared, reproducible tie-break rather than an
 * arbitrary one: the lexicographically smallest restricted-growth string over
 * the files taken in manifest declaration order.
 */
function* canonicalAssignments(length, blockCount) {
  const assignment = new Array(length).fill(0);

  function* place(index, usedBlocks) {
    if (length - index < blockCount - usedBlocks) return;
    if (index === length) {
      if (usedBlocks === blockCount) yield [...assignment];
      return;
    }
    const limit = Math.min(usedBlocks, blockCount - 1);
    for (let block = 0; block <= limit; block += 1) {
      assignment[index] = block;
      yield* place(index + 1, Math.max(usedBlocks, block + 1));
    }
  }

  yield* place(0, 0);
}

function subsetMakespanFor(files, model) {
  // An injected lookup is valid only for this exact files vector and model.
  const cache = new Map();
  return (mask) => {
    if (!cache.has(mask)) {
      const durations = files.filter((_, index) => mask & (1 << index)).map((file) => file.durationMs);
      cache.set(mask, executionUnitMakespanMs(durations, model));
    }
    return cache.get(mask);
  };
}

function scheduleUnits(files, assignment, unitCount, model, makespanForSubset) {
  const grouped = Array.from({ length: unitCount }, () => []);
  const masks = new Array(unitCount).fill(0);
  assignment.forEach((unitIndex, fileIndex) => {
    grouped[unitIndex].push(files[fileIndex]);
    masks[unitIndex] |= 1 << fileIndex;
  });
  return grouped.map((unitFiles, unitIndex) => ({
    files: unitFiles,
    makespanMs: makespanForSubset(masks[unitIndex]),
  }));
}

function assignmentIsFeasible(units, model) {
  if (units.some((unit) => unit.makespanMs > model.executionUnitCeilingMs)) return false;
  const aggregate = units.reduce((total, unit) => total + unit.makespanMs, 0) + model.jobOverheadMs;
  return aggregate <= model.aggregateCeilingMs;
}

/**
 * The smallest unit count the shipped file set can be scheduled at. Two lower
 * bounds are checked first because they hold at every unit count: a file that
 * cannot fit a unit on its own can never fit one, and the aggregate can never
 * drop below the total work spread across the workers of a single unit. Only
 * then does the model enumerate assignments, and it refuses rather than samples
 * when the file count or the unit count leaves its declared bounds.
 */
function computeMinimumUnitCount(files, model, makespanForSubset = subsetMakespanFor(files, model), observeAssignment) {
  if (files.length === 0) {
    return { minimumUnitCount: null, refusal: "the schedule model has no manifested files to schedule" };
  }
  if (files.length > model.maximumScheduledFileCount) {
    return {
      minimumUnitCount: null,
      refusal:
        `the schedule model refuses to enumerate ${files.length} files, above its declared bound of ` +
        `${model.maximumScheduledFileCount}; re-derive the bound deliberately rather than sampling assignments`,
    };
  }

  const overCeiling = files.filter(
    (file) => file.durationMs + model.executionUnitFixedCostMs > model.executionUnitCeilingMs,
  );
  if (overCeiling.length > 0) {
    return {
      minimumUnitCount: null,
      refusal:
        `no execution-unit count satisfies the model; binding constraint is the ${model.executionUnitCeilingMs}ms ` +
        `per-unit ceiling, which ${overCeiling
          .map((file) => `${file.fileName} (${file.durationMs + model.executionUnitFixedCostMs}ms alone)`)
          .join(", ")} exceeds on its own`,
    };
  }

  const totalWorkMs = files.reduce((total, file) => total + file.durationMs, 0);
  const aggregateLowerBoundMs =
    Math.ceil(totalWorkMs / model.maxWorkersPerExecutionUnit) + model.executionUnitFixedCostMs + model.jobOverheadMs;
  if (aggregateLowerBoundMs > model.aggregateCeilingMs) {
    return {
      minimumUnitCount: null,
      refusal:
        `no execution-unit count satisfies the model; binding constraint is the ${model.aggregateCeilingMs}ms ` +
        `aggregate, whose lower bound for this file set is already ${aggregateLowerBoundMs}ms`,
    };
  }

  const maximumUnitCount = Math.min(files.length, model.maximumEnumeratedUnitCount);
  for (let unitCount = 1; unitCount <= maximumUnitCount; unitCount += 1) {
    for (const assignment of canonicalAssignments(files.length, unitCount)) {
      observeAssignment?.("minimum", unitCount, assignment);
      const units = scheduleUnits(files, assignment, unitCount, model, makespanForSubset);
      if (assignmentIsFeasible(units, model)) {
        return { minimumUnitCount: unitCount, witness: units, refusal: null };
      }
    }
  }

  return {
    minimumUnitCount: null,
    refusal:
      `no execution-unit count up to the model's declared bound of ${model.maximumEnumeratedUnitCount} units ` +
      `satisfies both the ${model.executionUnitCeilingMs}ms per-unit ceiling and the ` +
      `${model.aggregateCeilingMs}ms aggregate`,
  };
}

function bestAssignmentAt(
  files,
  unitCount,
  model,
  makespanForSubset = subsetMakespanFor(files, model),
  observeAssignment,
) {
  if (unitCount < 1 || unitCount > files.length) return null;
  let best = null;
  for (const assignment of canonicalAssignments(files.length, unitCount)) {
    observeAssignment?.("oneFewer", unitCount, assignment);
    const units = scheduleUnits(files, assignment, unitCount, model, makespanForSubset);
    const worst = Math.max(...units.map((unit) => unit.makespanMs));
    if (!best || worst < best.worstMakespanMs) best = { units, worstMakespanMs: worst };
  }
  return best;
}

function calculateMinimumAndOneFewer(files, model, observeAssignment) {
  const makespanForSubset = subsetMakespanFor(files, model);
  const minimum = computeMinimumUnitCount(files, model, makespanForSubset, observeAssignment);
  const oneFewer =
    minimum.minimumUnitCount > 1
      ? bestAssignmentAt(files, minimum.minimumUnitCount - 1, model, makespanForSubset, observeAssignment)
      : null;
  return { ...minimum, oneFewer };
}

// ---------------------------------------------------------------------------
// Manifest shape validation. The manifest, the ceilings, and the model are all
// machine-readable contracts, so every field is closed and bounded here rather
// than trusted at the point of use.
// ---------------------------------------------------------------------------

/**
 * The closed schedule-model schema. Every field the model may carry is listed
 * with the exact constraint it has to satisfy, and nothing else may appear, so
 * a wrong type, a fractional bound, a negative cost, or a malformed provenance
 * value is rejected before any projection is derived from it. The upper bounds
 * are far above every shipped value; they exist so a malformed model cannot ask
 * the assignment enumeration for an unbounded search.
 */
const scheduleModelFieldConstraints = Object.freeze({
  referenceRunId: Object.freeze({ kind: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  referenceJobId: Object.freeze({ kind: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  referenceJobName: Object.freeze({ kind: "text", pattern: /^[A-Za-z0-9][A-Za-z0-9 ():._/-]*$/ }),
  referenceHeadSha: Object.freeze({ kind: "text", pattern: /^[0-9a-f]{40}$/ }),
  referenceEvent: Object.freeze({ kind: "text", pattern: /^[a-z][a-z0-9_]*$/ }),
  maxWorkersPerExecutionUnit: Object.freeze({ kind: "integer", minimum: 1, maximum: 64 }),
  testFileFixedCostMs: Object.freeze({ kind: "integer", minimum: 0, maximum: 3_600_000 }),
  executionUnitFixedCostMs: Object.freeze({ kind: "integer", minimum: 0, maximum: 3_600_000 }),
  jobOverheadMs: Object.freeze({ kind: "integer", minimum: 0, maximum: 3_600_000 }),
  executionUnitCeilingMs: Object.freeze({ kind: "integer", minimum: 1, maximum: 3_600_000 }),
  aggregateCeilingMs: Object.freeze({ kind: "integer", minimum: 1, maximum: 3_600_000 }),
  maximumCaseReferenceDurationMs: Object.freeze({ kind: "integer", minimum: 1, maximum: 3_600_000 }),
  maximumScheduledFileCount: Object.freeze({ kind: "integer", minimum: 1, maximum: 16 }),
  maximumEnumeratedUnitCount: Object.freeze({ kind: "integer", minimum: 1, maximum: 16 }),
});
const scheduleModelFieldNames = Object.freeze(Object.keys(scheduleModelFieldConstraints));
const scheduleModelFieldAllowlist = new Set(scheduleModelFieldNames);

/**
 * The relationships that have to hold between model fields for the projection
 * to mean anything: a unit has to have room for one file's fixed costs, the job
 * overhead has to leave aggregate budget, a single full unit plus that overhead
 * has to fit the aggregate, and the unit-count enumeration cannot exceed the
 * file-count enumeration it draws from.
 */
const scheduleModelRelationships = Object.freeze([
  Object.freeze({
    holds: (model) => model.testFileFixedCostMs + model.executionUnitFixedCostMs < model.executionUnitCeilingMs,
    describe: (model) =>
      `testFileFixedCostMs ${model.testFileFixedCostMs} plus executionUnitFixedCostMs ` +
      `${model.executionUnitFixedCostMs} must leave room under the ${model.executionUnitCeilingMs}ms per-unit ceiling`,
  }),
  Object.freeze({
    holds: (model) => model.jobOverheadMs < model.aggregateCeilingMs,
    describe: (model) =>
      `jobOverheadMs ${model.jobOverheadMs} must be below the ${model.aggregateCeilingMs}ms aggregate ceiling`,
  }),
  Object.freeze({
    holds: (model) => model.executionUnitCeilingMs + model.jobOverheadMs <= model.aggregateCeilingMs,
    describe: (model) =>
      `executionUnitCeilingMs ${model.executionUnitCeilingMs} plus jobOverheadMs ${model.jobOverheadMs} must fit ` +
      `the ${model.aggregateCeilingMs}ms aggregate ceiling`,
  }),
  Object.freeze({
    holds: (model) => model.maximumEnumeratedUnitCount <= model.maximumScheduledFileCount,
    describe: (model) =>
      `maximumEnumeratedUnitCount ${model.maximumEnumeratedUnitCount} must not exceed maximumScheduledFileCount ` +
      `${model.maximumScheduledFileCount}`,
  }),
]);

function describeScheduleModelConstraint(constraint) {
  return constraint.kind === "integer"
    ? `an integer between ${constraint.minimum} and ${constraint.maximum}`
    : `a string matching ${constraint.pattern.source}`;
}

function scheduleModelFieldSatisfies(value, constraint) {
  if (constraint.kind === "integer") {
    return (
      typeof value === "number" &&
      Number.isFinite(value) &&
      Number.isInteger(value) &&
      value >= constraint.minimum &&
      value <= constraint.maximum
    );
  }
  return typeof value === "string" && constraint.pattern.test(value);
}

/**
 * Closes the schedule model the same way the manifest and the ceilings are
 * closed: the exact allowed key set, every field's own type and range, the
 * identity and provenance syntax of the reference job, and every relationship
 * between fields. A model that fails any of these is never used to project a
 * schedule.
 */
function validateScheduleModelShape(model) {
  if (typeof model !== "object" || model === null || Array.isArray(model)) {
    return {
      model: null,
      violations: [
        "the execution-unit schedule model must be a plain record with Object.prototype or null as its prototype",
      ],
    };
  }

  const violations = [];
  let prototype;
  try {
    prototype = Object.getPrototypeOf(model);
  } catch {
    return {
      model: null,
      violations: ["the execution-unit schedule model prototype could not be inspected"],
    };
  }
  if (prototype !== Object.prototype && prototype !== null) {
    return {
      model: null,
      violations: [
        "the execution-unit schedule model must be a plain record with Object.prototype or null as its prototype",
      ],
    };
  }

  let ownKeys;
  try {
    ownKeys = Reflect.ownKeys(model);
  } catch {
    return {
      model: null,
      violations: ["the execution-unit schedule model own properties could not be inspected"],
    };
  }

  const validatedValues = Object.create(null);
  for (const key of ownKeys) {
    if (typeof key === "symbol") {
      violations.push(`the execution-unit schedule model must not declare symbol field '${String(key)}'`);
      continue;
    }

    let descriptor;
    try {
      descriptor = Object.getOwnPropertyDescriptor(model, key);
    } catch {
      violations.push(`the execution-unit schedule model own property '${key}' could not be inspected`);
      continue;
    }
    if (!descriptor) {
      violations.push(`the execution-unit schedule model own property '${key}' has no descriptor`);
      continue;
    }
    if (!descriptor.enumerable) {
      violations.push(`the execution-unit schedule model own property '${key}' must be enumerable`);
    }
    if (!("value" in descriptor)) {
      violations.push(`the execution-unit schedule model own property '${key}' must be a data property`);
      continue;
    }
    if (!scheduleModelFieldAllowlist.has(key)) {
      violations.push(`the execution-unit schedule model declares unknown field '${key}'`);
      continue;
    }
    validatedValues[key] = descriptor.value;
  }
  for (const fieldName of scheduleModelFieldNames) {
    const constraint = scheduleModelFieldConstraints[fieldName];
    if (!Object.hasOwn(validatedValues, fieldName)) {
      violations.push(`the execution-unit schedule model must declare ${fieldName}`);
      continue;
    }
    if (!scheduleModelFieldSatisfies(validatedValues[fieldName], constraint)) {
      violations.push(
        `the execution-unit schedule model field ${fieldName} must be ${describeScheduleModelConstraint(constraint)}`,
      );
    }
  }
  if (violations.length > 0) return { model: null, violations };

  for (const relationship of scheduleModelRelationships) {
    if (!relationship.holds(validatedValues)) {
      violations.push(`the execution-unit schedule model is inconsistent: ${relationship.describe(validatedValues)}`);
    }
  }
  return { model: violations.length === 0 ? validatedValues : null, violations };
}

function validateManifestShape(manifest, ceilings, model) {
  const violations = [];
  const allowedPartitionKeys = new Set(["executionUnit", "databaseSuffix", "bootBearingCases", "cases"]);
  const allowedCaseKeys = new Set(["name", "referenceDurationMs", "identity"]);
  const suffixOwners = new Map();

  for (const [fileName, partition] of Object.entries(manifest)) {
    if (typeof partition !== "object" || partition === null) {
      violations.push(`${fileName} manifest entry must be an object`);
      continue;
    }
    for (const key of Object.keys(partition)) {
      if (!allowedPartitionKeys.has(key)) violations.push(`${fileName} manifest entry declares unknown field '${key}'`);
    }
    if (typeof partition.executionUnit !== "string" || !dbPartitionScriptNamePattern.test(partition.executionUnit)) {
      violations.push(`${fileName} must declare an executionUnit matching test:db:<number>`);
    } else if (!(partition.executionUnit in ceilings)) {
      violations.push(`${partition.executionUnit} must declare a boot-bearing case ceiling`);
    }
    if (typeof partition.databaseSuffix !== "string" || partition.databaseSuffix.length === 0) {
      violations.push(`${fileName} must declare a non-empty databaseSuffix`);
    } else if (suffixOwners.has(partition.databaseSuffix)) {
      violations.push(
        `${fileName} declares databaseSuffix '${partition.databaseSuffix}' already declared by ` +
          suffixOwners.get(partition.databaseSuffix),
      );
    } else {
      suffixOwners.set(partition.databaseSuffix, fileName);
    }
    if (!Array.isArray(partition.cases) || partition.cases.length === 0) {
      violations.push(`${fileName} must declare at least one case`);
      continue;
    }

    const caseNames = new Set();
    for (const [index, testCase] of partition.cases.entries()) {
      const label = `${fileName} case ${index}`;
      if (typeof testCase !== "object" || testCase === null) {
        violations.push(`${label} must be an object`);
        continue;
      }
      for (const key of Object.keys(testCase)) {
        if (!allowedCaseKeys.has(key)) violations.push(`${label} declares unknown field '${key}'`);
      }
      if (typeof testCase.name !== "string" || testCase.name.length === 0) {
        violations.push(`${label} must declare a non-empty name`);
      } else if (caseNames.has(testCase.name)) {
        violations.push(`${fileName} declares case '${testCase.name}' more than once`);
      } else {
        caseNames.add(testCase.name);
      }
      const caseLabel = typeof testCase.name === "string" ? `'${testCase.name}'` : label;
      if (
        typeof testCase.referenceDurationMs !== "number" ||
        !Number.isInteger(testCase.referenceDurationMs) ||
        testCase.referenceDurationMs < 0 ||
        testCase.referenceDurationMs > model.maximumCaseReferenceDurationMs
      ) {
        violations.push(
          `${fileName} case ${caseLabel} must declare an integer referenceDurationMs between 0 and ` +
            `${model.maximumCaseReferenceDurationMs}; a case with no reference duration is never scheduled as zero`,
        );
      }
      if (typeof testCase.identity !== "string" || !caseIdentityPattern.test(testCase.identity)) {
        violations.push(
          `${fileName} case ${caseLabel} must declare a frozen ${caseIdentityDigestLength}-character identity value`,
        );
      }
    }

    if (partition.bootBearingCases !== "all") {
      if (!Array.isArray(partition.bootBearingCases)) {
        violations.push(`${fileName} bootBearingCases must be "all" or a list of case names`);
      } else {
        const declared = new Set();
        for (const caseName of partition.bootBearingCases) {
          if (typeof caseName !== "string") {
            violations.push(`${fileName} bootBearingCases entries must be case-name strings`);
            continue;
          }
          if (declared.has(caseName)) {
            violations.push(`${fileName} boot-bearing case classification contains duplicates`);
            continue;
          }
          declared.add(caseName);
          if (!caseNames.has(caseName)) {
            violations.push(`${fileName} classifies unknown boot-bearing case '${caseName}'`);
          }
        }
      }
    }
  }

  for (const [scriptName, ceiling] of Object.entries(ceilings)) {
    if (!dbPartitionScriptNamePattern.test(scriptName)) {
      violations.push(`boot-bearing case ceiling '${scriptName}' must name a test:db:<number> execution unit`);
    }
    if (typeof ceiling !== "number" || !Number.isInteger(ceiling) || ceiling < 0) {
      violations.push(`${scriptName} boot-bearing case ceiling must be a non-negative integer`);
    }
  }

  return violations;
}

function bootBearingCaseCount(partition) {
  return partition.bootBearingCases === "all" ? partition.cases.length : partition.bootBearingCases.length;
}

// ---------------------------------------------------------------------------
// Measured one-fewer-unit floor. Per-file timings depend on the topology they
// were measured under, so one capture's model can call a unit count feasible
// that hosted CI has measured as infeasible. A paired capture of the same
// frozen workload at one fewer unit, whose own projection exceeds the per-unit
// ceiling, raises the effective minimum to the shipped count. It never lowers
// the model's minimum, and absent or unbound evidence changes no violation.
// ---------------------------------------------------------------------------

/**
 * The declared floor: `null`, or the frozen result of
 * deriveBootstrapDbMeasuredOneFewerUnitFloor over two committed captures, which
 * the Unit test binds to those captures.
 */
export const bootstrapDbMeasuredOneFewerUnitFloor = Object.freeze({
  shippedReferenceRunId: 41551303861,
  pairedReferenceRunId: 41551303861,
  pairedReferenceJobId: 125639537134,
  pairedArtifactSha256: "17c10548024947a1c023802ef92b91ffd4198633703b2665bae57487c325e99e",
  unitCount: 2,
  assignment: {
    "bootstrap-production-reconciliation.db.test.ts": "test:db:1",
    "authoritative-seed-resume-core.db.test.ts": "test:db:1",
    "authoritative-seed-resume-reconciliation.db.test.ts": "test:db:1",
    "bootstrap-lock-contention.db.test.ts": "test:db:1",
    "connector-mount-gate-isolation.db.test.ts": "test:db:2",
    "seed-command-full-pools.db.test.ts": "test:db:2",
    "bootstrap-scenario.db.test.ts": "test:db:2",
    "catalog-seed-aggregate-state.db.test.ts": "test:db:2",
    "bootstrap-shared-seed-command.db.test.ts": "test:db:2",
    "inventory-seed-resume.db.test.ts": "test:db:2",
    "catalog-seed-interruption-resume.db.test.ts": "test:db:2",
    "authoritative-seed-resume-recovery.db.test.ts": "test:db:2",
  },
  unitMakespansMs: {
    "test:db:1": 309280,
    "test:db:2": 440583,
  },
});

const measuredFloorProvenanceFields = Object.freeze([
  "node",
  "pnpm",
  "vitest",
  "imageOS",
  "imageVersion",
  "postgresImageDigests",
  "maxWorkers",
  "workspaceConcurrency",
  "laneMode",
  "modeledUnitCeilingMs",
  "modeledAggregateCeilingMs",
]);
const measuredFloorModelFields = Object.freeze([
  "executionUnitCeilingMs",
  "aggregateCeilingMs",
  "maxWorkersPerExecutionUnit",
]);

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sameJson(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function measuredCaptureGap(capture) {
  if (!isRecord(capture)) return "it is not a record";
  for (const field of ["provenance", "model", "sourceBindings"]) {
    if (!isRecord(capture[field])) return `${field} is not a record`;
  }
  const modelViolations = validateScheduleModelShape(capture.model).violations;
  if (modelViolations.length > 0) return modelViolations[0];
  const missing = measuredFloorProvenanceFields.find((field) => !Object.hasOwn(capture.provenance, field));
  if (missing) return `provenance does not declare ${missing}`;
  if (
    typeof capture.provenance.artifactSha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(capture.provenance.artifactSha256)
  ) {
    return "provenance artifactSha256 is not a SHA-256 digest";
  }
  if (!Array.isArray(capture.files) || !Array.isArray(capture.nonBootstrapFiles)) {
    return "files and nonBootstrapFiles are not both lists";
  }
  if (capture.files.length === 0 || capture.files.length > capture.model.maximumScheduledFileCount) {
    return `it measures ${capture.files.length} bootstrap files, outside 1 to ${capture.model.maximumScheduledFileCount}`;
  }
  const textFields = (record, fields) => isRecord(record) && fields.every((field) => typeof record[field] === "string");
  for (const file of capture.files) {
    if (
      !textFields(file, ["fileName", "testPath", "sourceSha256", "executionUnit"]) ||
      !dbPartitionScriptNamePattern.test(file.executionUnit) ||
      !Array.isArray(file.cases) ||
      !file.cases.every(
        (testCase) =>
          textFields(testCase, ["name", "identity"]) &&
          Number.isFinite(testCase.durationMs) &&
          testCase.durationMs >= 0,
      )
    ) {
      return "a bootstrap file is not a measured file record";
    }
  }
  if (!capture.nonBootstrapFiles.every((file) => textFields(file, ["testPath", "sourceSha256"]))) {
    return "a non-bootstrap file is not a measured file record";
  }
  if (new Set(capture.files.map((file) => file.fileName)).size !== capture.files.length) {
    return "it measures a bootstrap file more than once";
  }
  if (new Set(capture.nonBootstrapFiles.map((file) => file.testPath)).size !== capture.nonBootstrapFiles.length) {
    return "it measures a non-bootstrap file more than once";
  }
  return null;
}

/** Each unit's projection: Σceil(case durationMs) + testFileFixedCostMs per file, under the capture's own model. */
function projectMeasuredCaptureUnits(capture) {
  const durationsByUnit = new Map();
  for (const file of capture.files) {
    const durationMs =
      file.cases.reduce((total, testCase) => total + Math.ceil(testCase.durationMs), 0) +
      capture.model.testFileFixedCostMs;
    durationsByUnit.set(file.executionUnit, [...(durationsByUnit.get(file.executionUnit) ?? []), durationMs]);
  }
  return [...durationsByUnit.keys()].sort(compareExecutionUnitNames).map((scriptName) => ({
    scriptName,
    makespanMs: executionUnitMakespanMs(durationsByUnit.get(scriptName), capture.model),
  }));
}

function firstMeasuredCaptureDifference(shippedCapture, pairedCapture) {
  const pairedFiles = new Map(pairedCapture.files.map((file) => [file.fileName, file]));
  const caseKeys = (file) => file.cases.map(({ name, identity }) => [name, identity]);
  for (const file of shippedCapture.files) {
    const paired = pairedFiles.get(file.fileName);
    const difference = !paired
      ? "is missing from the paired capture"
      : paired.testPath !== file.testPath
        ? "has a different testPath"
        : paired.sourceSha256 !== file.sourceSha256
          ? "has a different sourceSha256"
          : !sameJson(caseKeys(paired), caseKeys(file))
            ? "has different ordered case names or identities"
            : null;
    if (difference) {
      return `the paired capture's bootstrap files differ from the shipped capture's: ${file.fileName} ${difference}`;
    }
    pairedFiles.delete(file.fileName);
  }
  const [unshippedFileName] = pairedFiles.keys();
  if (unshippedFileName !== undefined) {
    return `the paired capture's bootstrap files differ from the shipped capture's: ${unshippedFileName} is not in the shipped capture`;
  }

  const shippedNonBootstrap = new Map(
    shippedCapture.nonBootstrapFiles.map((file) => [file.testPath, file.sourceSha256]),
  );
  const pairedNonBootstrap = new Map(pairedCapture.nonBootstrapFiles.map((file) => [file.testPath, file.sourceSha256]));
  for (const testPath of new Set([...shippedNonBootstrap.keys(), ...pairedNonBootstrap.keys()])) {
    if (shippedNonBootstrap.get(testPath) !== pairedNonBootstrap.get(testPath)) {
      return `the paired capture's nonBootstrapFiles differ from the shipped capture's at ${testPath}`;
    }
  }

  const bindingPaths = new Set([
    ...Object.keys(shippedCapture.sourceBindings),
    ...Object.keys(pairedCapture.sourceBindings),
  ]);
  for (const path of bindingPaths) {
    if (
      !Object.hasOwn(shippedCapture.sourceBindings, path) ||
      !Object.hasOwn(pairedCapture.sourceBindings, path) ||
      shippedCapture.sourceBindings[path] !== pairedCapture.sourceBindings[path]
    ) {
      return `the paired capture's sourceBindings differ from the shipped capture's at ${path}`;
    }
  }

  for (const field of measuredFloorProvenanceFields) {
    if (!sameJson(shippedCapture.provenance[field], pairedCapture.provenance[field])) {
      return `the paired capture's provenance ${field} differs from the shipped capture's`;
    }
  }
  for (const field of measuredFloorModelFields) {
    if (shippedCapture.model[field] !== pairedCapture.model[field]) {
      return `the paired capture's model ${field} differs from the shipped capture's`;
    }
  }
  return null;
}

/**
 * Derives the floor from a shipped capture and a paired capture of the same
 * frozen workload whose only topology delta is its unit assignment. The paired
 * capture has to measure exactly one fewer unit, its own projection has to
 * exceed the per-unit ceiling, and the shipped capture's own projection has to
 * fit both ceilings. Projections never use observed wall time.
 */
export function deriveBootstrapDbMeasuredOneFewerUnitFloor({ shippedCapture, pairedCapture } = {}) {
  const refuse = (refusal) => ({ floor: null, refusal });
  for (const [label, capture] of [
    ["shipped", shippedCapture],
    ["paired", pairedCapture],
  ]) {
    const gap = measuredCaptureGap(capture);
    if (gap) return refuse(`the ${label} capture is malformed: ${gap}`);
  }

  const difference = firstMeasuredCaptureDifference(shippedCapture, pairedCapture);
  if (difference) return refuse(difference);

  const shippedUnits = projectMeasuredCaptureUnits(shippedCapture);
  const pairedUnits = projectMeasuredCaptureUnits(pairedCapture);
  if (pairedUnits.length !== shippedUnits.length - 1) {
    return refuse(
      `the paired capture measures ${pairedUnits.length} execution unit(s), not one fewer than the shipped ` +
        `capture's ${shippedUnits.length}`,
    );
  }
  // Both captures declare these ceilings identically; the comparison above refuses otherwise.
  const { executionUnitCeilingMs, aggregateCeilingMs } = shippedCapture.model;
  const pairedPeakMs = Math.max(...pairedUnits.map((unit) => unit.makespanMs));
  if (pairedPeakMs <= executionUnitCeilingMs) {
    return refuse(
      `the paired capture's ${pairedUnits.length}-unit projection peaks at ${pairedPeakMs}ms, within the ` +
        `${executionUnitCeilingMs}ms per-unit ceiling`,
    );
  }
  if (!assignmentIsFeasible(shippedUnits, shippedCapture.model)) {
    return refuse(
      `the shipped capture's own ${shippedUnits.length}-unit projection exceeds the ${executionUnitCeilingMs}ms ` +
        `per-unit ceiling or the ${aggregateCeilingMs}ms aggregate`,
    );
  }

  return {
    floor: Object.freeze({
      shippedReferenceRunId: shippedCapture.model.referenceRunId,
      pairedReferenceRunId: pairedCapture.model.referenceRunId,
      pairedReferenceJobId: pairedCapture.model.referenceJobId,
      pairedArtifactSha256: pairedCapture.provenance.artifactSha256,
      unitCount: pairedUnits.length,
      assignment: Object.freeze(
        Object.fromEntries(pairedCapture.files.map((file) => [file.fileName, file.executionUnit])),
      ),
      unitMakespansMs: Object.freeze(Object.fromEntries(pairedUnits.map((unit) => [unit.scriptName, unit.makespanMs]))),
    }),
    refusal: null,
  };
}

/** Whether a declared floor applies to this projected schedule, and why. */
function measuredOneFewerUnitFloorVerdict({
  floor,
  modelRefused,
  scheduleModel,
  partitionFileNames,
  shippedUnits,
  aggregateWithOverheadMs,
}) {
  const notApplied = (reason) => ({ applied: false, reason });
  if (floor === null || floor === undefined) return notApplied("no measured one-fewer-unit floor is declared");
  if (modelRefused)
    return notApplied("the schedule model refused, so the measured one-fewer-unit floor is not applied");
  if (!isRecord(floor) || !isRecord(floor.assignment) || !isRecord(floor.unitMakespansMs)) {
    return notApplied("the measured one-fewer-unit floor is not a floor record");
  }
  if (floor.shippedReferenceRunId !== scheduleModel.referenceRunId) {
    return notApplied(
      `the measured one-fewer-unit floor binds shipped reference run ${floor.shippedReferenceRunId}, not the ` +
        `schedule model's ${scheduleModel.referenceRunId}`,
    );
  }
  const assignedFiles = Object.keys(floor.assignment);
  if (
    assignedFiles.length !== partitionFileNames.length ||
    !partitionFileNames.every((fileName) => Object.hasOwn(floor.assignment, fileName))
  ) {
    return notApplied("the measured one-fewer-unit floor assignment does not cover exactly the manifested files");
  }
  const assignedUnitCount = new Set(Object.values(floor.assignment)).size;
  if (assignedUnitCount !== floor.unitCount) {
    return notApplied(
      `the measured one-fewer-unit floor assignment spans ${assignedUnitCount} unit(s), not its declared ${floor.unitCount}`,
    );
  }
  if (floor.unitCount !== shippedUnits.length - 1) {
    return notApplied(
      `the measured one-fewer-unit floor measures ${floor.unitCount} unit(s), not one fewer than the ` +
        `${shippedUnits.length} observed`,
    );
  }
  const [binding] = Object.entries(floor.unitMakespansMs)
    .filter(([, makespanMs]) => Number.isFinite(makespanMs) && makespanMs > scheduleModel.executionUnitCeilingMs)
    .sort(([, left], [, right]) => right - left);
  if (!binding) {
    return notApplied(
      `no unit of the measured one-fewer-unit floor exceeds the ${scheduleModel.executionUnitCeilingMs}ms per-unit ceiling`,
    );
  }
  if (
    shippedUnits.some((unit) => unit.makespanMs > scheduleModel.executionUnitCeilingMs) ||
    aggregateWithOverheadMs > scheduleModel.aggregateCeilingMs
  ) {
    return notApplied(
      "the shipped schedule exceeds the per-unit ceiling or the aggregate, so the measured one-fewer-unit floor " +
        "is not applied",
    );
  }
  return {
    applied: true,
    reason:
      `measured capture run ${floor.pairedReferenceRunId} projects ${binding[0]} at ${binding[1]}ms, above the ` +
      `${scheduleModel.executionUnitCeilingMs}ms per-unit ceiling, at ${floor.unitCount} units`,
  };
}

function unprojectedExecutionUnitSchedule(measuredOneFewerUnitFloor) {
  return {
    units: [],
    files: [],
    observedUnitCount: 0,
    minimumUnitCount: null,
    effectiveMinimumUnitCount: null,
    measuredOneFewerUnitFloor: measuredOneFewerUnitFloorVerdict({
      floor: measuredOneFewerUnitFloor,
      modelRefused: true,
    }),
    aggregateMs: 0,
    aggregateWithOverheadMs: 0,
    oneFewerUnit: null,
    violations: [],
  };
}

/**
 * Projects the schedule over every observed execution unit — including a unit
 * hosted CI executes that owns no manifested file, whose makespan is zero but
 * whose presence still counts against the minimum-unit comparison.
 */
function projectExecutionUnitSchedule({
  manifest,
  partitionFileNames,
  observedUnitNames,
  executionUnitBootBearingCaseCeilings,
  requiredBootBearingCapacity,
  scheduleModel,
  measuredOneFewerUnitFloor,
}) {
  const violations = [];
  const scheduledFiles = partitionFileNames.map((fileName) => {
    const partition = manifest[fileName];
    const caseDurationMs = partition.cases.reduce(
      (total, testCase) => total + (Number.isInteger(testCase?.referenceDurationMs) ? testCase.referenceDurationMs : 0),
      0,
    );
    return {
      fileName,
      executionUnit: partition.executionUnit,
      caseCount: partition.cases.length,
      caseDurationMs,
      durationMs: caseDurationMs + scheduleModel.testFileFixedCostMs,
    };
  });

  const shippedUnits = observedUnitNames.map((scriptName) => {
    const unitFiles = scheduledFiles.filter((file) => file.executionUnit === scriptName);
    return {
      scriptName,
      files: unitFiles,
      makespanMs: executionUnitMakespanMs(
        unitFiles.map((file) => file.durationMs),
        scheduleModel,
      ),
      bootBearingCaseCount: partitionFileNames
        .filter((fileName) => manifest[fileName].executionUnit === scriptName)
        .reduce((count, fileName) => count + bootBearingCaseCount(manifest[fileName]), 0),
      bootBearingCeiling: executionUnitBootBearingCaseCeilings[scriptName] ?? null,
    };
  });

  for (const unit of shippedUnits) {
    if (unit.files.length > scheduleModel.maximumScheduledFileCount) {
      violations.push(
        `${unit.scriptName} schedules ${unit.files.length} files, above the model's declared bound of ` +
          `${scheduleModel.maximumScheduledFileCount}`,
      );
      continue;
    }
    if (unit.makespanMs > scheduleModel.executionUnitCeilingMs) {
      violations.push(
        `${unit.scriptName} has a projected makespan of ${unit.makespanMs}ms, exceeding the ` +
          `${scheduleModel.executionUnitCeilingMs}ms per-unit ceiling`,
      );
    }
  }

  const aggregateMs = shippedUnits.reduce((total, unit) => total + unit.makespanMs, 0);
  const aggregateWithOverheadMs = aggregateMs + scheduleModel.jobOverheadMs;
  if (aggregateWithOverheadMs > scheduleModel.aggregateCeilingMs) {
    violations.push(
      `the projected aggregate of ${aggregateMs}ms across ${shippedUnits.length} execution units plus the ` +
        `${scheduleModel.jobOverheadMs}ms job overhead is ${aggregateWithOverheadMs}ms, exceeding the ` +
        `${scheduleModel.aggregateCeilingMs}ms aggregate ceiling`,
    );
  }

  const { minimumUnitCount, refusal, oneFewer } = calculateMinimumAndOneFewer(scheduledFiles, scheduleModel);
  // Taking the largest ceilings first gives an upper bound on what any smaller
  // topology could hold, regardless of which files could actually be packed.
  const bootCeilings = shippedUnits
    .map((unit) => unit.bootBearingCeiling)
    .filter((ceiling) => Number.isSafeInteger(ceiling) && ceiling > 0)
    .sort((left, right) => right - left);
  let bootCapacity = 0;
  let bootCapacityMinimumUnitCount = 0;
  while (bootCapacity < requiredBootBearingCapacity && bootCapacityMinimumUnitCount < bootCeilings.length) {
    bootCapacity += bootCeilings[bootCapacityMinimumUnitCount++];
  }
  if (bootCapacity < requiredBootBearingCapacity) {
    violations.push(
      `the shipped topology provides ${bootCapacity} boot-bearing case slots, below the required ${requiredBootBearingCapacity}`,
    );
  }
  const floorVerdict = measuredOneFewerUnitFloorVerdict({
    floor: measuredOneFewerUnitFloor,
    modelRefused: Boolean(refusal),
    scheduleModel,
    partitionFileNames,
    shippedUnits,
    aggregateWithOverheadMs,
  });
  const effectiveMinimumUnitCount = refusal
    ? null
    : Math.max(minimumUnitCount, bootCapacityMinimumUnitCount, floorVerdict.applied ? shippedUnits.length : 0);
  if (refusal) {
    violations.push(refusal);
  } else if (shippedUnits.length > effectiveMinimumUnitCount) {
    violations.push(
      `the shipped topology spends ${shippedUnits.length} execution units where the schedule model's ` +
        `minimumUnitCount for the same file set is ${effectiveMinimumUnitCount}; execution units of one workspace run ` +
        "serially, so an unnecessary unit is spent aggregate budget",
    );
  } else if (shippedUnits.length < effectiveMinimumUnitCount) {
    violations.push(
      `the shipped topology spends ${shippedUnits.length} execution units below the schedule model's ` +
        `minimumUnitCount of ${effectiveMinimumUnitCount}`,
    );
  }

  return {
    units: shippedUnits.map((unit) => ({
      scriptName: unit.scriptName,
      fileNames: unit.files.map((file) => file.fileName),
      makespanMs: unit.makespanMs,
      bootBearingCaseCount: unit.bootBearingCaseCount,
      bootBearingCeiling: unit.bootBearingCeiling,
    })),
    files: scheduledFiles,
    observedUnitCount: shippedUnits.length,
    minimumUnitCount: minimumUnitCount ?? null,
    effectiveMinimumUnitCount,
    measuredOneFewerUnitFloor: floorVerdict,
    aggregateMs,
    aggregateWithOverheadMs,
    oneFewerUnit: oneFewer
      ? {
          unitCount: minimumUnitCount - 1,
          units: oneFewer.units.map((unit) => ({
            fileNames: unit.files.map((file) => file.fileName),
            makespanMs: unit.makespanMs,
          })),
        }
      : null,
    violations,
  };
}

// ---------------------------------------------------------------------------

export function checkBootstrapDbEnrollment({
  platformApiRoot,
  manifest = bootstrapDbEnrollmentManifest,
  executionUnitBootBearingCaseCeilings = bootstrapDbExecutionUnitBootBearingCaseCeilings,
  requiredBootBearingCapacity = minimumBootBearingCapacity,
  scheduleModel = bootstrapDbScheduleModel,
  nonBootstrapCensus = platformApiProductDbProofCensus,
  measuredOneFewerUnitFloor = bootstrapDbMeasuredOneFewerUnitFloor,
} = {}) {
  const root = platformApiRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const testDirectory = resolve(root, "__tests__");
  const violations = [];
  const discoveredCases = new Map();
  const filesToInspect = [];
  let packageScripts = {};

  const scheduleModelValidation = validateScheduleModelShape(scheduleModel);
  const validatedScheduleModel = scheduleModelValidation.model;
  const scheduleModelIsUsable = validatedScheduleModel !== null;
  violations.push(...scheduleModelValidation.violations);
  const bootCapacityIsUsable = Number.isSafeInteger(requiredBootBearingCapacity) && requiredBootBearingCapacity >= 0;
  if (!bootCapacityIsUsable) {
    violations.push("required boot-bearing case capacity must be a non-negative safe integer");
  }
  if (validatedScheduleModel) {
    violations.push(...validateManifestShape(manifest, executionUnitBootBearingCaseCeilings, validatedScheduleModel));
  }

  try {
    packageScripts = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")).scripts ?? {};
  } catch (error) {
    violations.push(`${resolve(root, "package.json")} could not be read: ${error.message}`);
  }

  const partitionFileNames = Object.keys(manifest);
  const census = derivePlatformApiDbTestCensus({ platformApiRoot: root });
  const configExcludes = readVitestIncludeGlobs(root).excludes ?? [];
  violations.push(...census.violations);
  const manifestedPaths = new Map(partitionFileNames.map((fileName) => [`__tests__/${fileName}`, fileName]));
  const bootstrapEntries = new Set(census.bootstrapEntries);
  const dbEntries = new Set(census.dbEntries);
  const partitionMemberships = new Map(
    [...new Set([...manifestedPaths.keys(), ...dbEntries])].map((entry) => [entry, []]),
  );
  const partitionScripts = selectedDbPartitionScripts(packageScripts);
  if (partitionScripts.length === 0) {
    violations.push("package.json must publish at least one numbered test:db:* partition script");
  }
  for (const [scriptName] of partitionScripts) {
    if (!dbPartitionScriptNamePattern.test(scriptName)) {
      violations.push(
        `${scriptName} is selected and executed by the ${dbTestScriptSelector} workspace selector but is not a ` +
          "numbered test:db:<number> execution unit, so its cost is never scheduled",
      );
    }
  }
  for (const [scriptName, command] of partitionScripts) {
    const { filter, options } = readVitestInvocation(command, scriptName, violations);
    if (
      (options.config !== undefined && resolve(root, options.config) !== resolve(root, "vitest.config.ts")) ||
      options.root ||
      options.dir ||
      options.project ||
      options.testNamePattern ||
      options.shard ||
      options.changed ||
      options.related
    ) {
      violations.push(
        `${scriptName} changes the canonical Vitest discovery or case selection; complete DB entry execution is required`,
      );
    }
    if (filter.length === 0) violations.push(`${scriptName} must select explicit DB test entry filters`);
    const excludes = [...configExcludes, ...(options.exclude ?? [])].map((glob) =>
      globToRegExp(glob.replaceAll("\\", "/")),
    );
    for (const value of filter) {
      const normalized = value.replaceAll("\\", "/").replace(/^\.\//, "");
      const matches = census.entries.filter((entry) => entry.toLowerCase().includes(normalized.toLowerCase()));
      if (matches.length !== 1) {
        violations.push(`${scriptName} filter '${value}' must select exactly one test entry; found ${matches.length}`);
        continue;
      }
      const [entry] = matches;
      if (excludes.some((pattern) => pattern.test(entry))) {
        violations.push(`${scriptName} excludes selected DB test entry '${entry}'`);
        continue;
      }
      if (bootstrapEntries.has(entry) && !manifestedPaths.has(entry)) {
        violations.push(`${scriptName} references unmanifested bootstrap DB file '${entry}'`);
      } else if (!dbEntries.has(entry)) {
        violations.push(`${scriptName} selects non-DB test entry '${entry}'`);
      }
      partitionMemberships.get(entry)?.push(scriptName);
    }
  }
  for (const [entry, memberships] of partitionMemberships) {
    const fileName = manifestedPaths.get(entry) ?? entry;
    if (memberships.length !== 1) {
      violations.push(
        `${fileName} must appear in exactly one numbered test:db:* partition script; found ${memberships.length}${
          memberships.length > 0 ? ` (${memberships.join(", ")})` : ""
        }`,
      );
      if (memberships.length === 0 && dbEntries.has(entry)) {
        violations.push(`${entry} is not selected by any numbered unit`);
      }
    } else if (manifest[fileName] && memberships[0] !== manifest[fileName].executionUnit) {
      violations.push(`${fileName} belongs in ${manifest[fileName].executionUnit}, not ${memberships[0]}`);
    }
  }

  if (
    validatedScheduleModel &&
    (nonBootstrapCensus.referenceRunId !== validatedScheduleModel.referenceRunId ||
      nonBootstrapCensus.referenceJobId !== validatedScheduleModel.referenceJobId)
  ) {
    violations.push(
      "non-bootstrap DB census reference is stale relative to the schedule model; re-measurement required",
    );
  }
  const nonBootstrapEntries = new Set(census.dbEntries.filter((entry) => !bootstrapEntries.has(entry)));
  for (const entry of new Set([...nonBootstrapEntries, ...Object.keys(nonBootstrapCensus.entries)])) {
    const expectedUnit = nonBootstrapCensus.entries[entry];
    const memberships = partitionMemberships.get(entry) ?? [];
    if (
      !nonBootstrapEntries.has(entry) ||
      !expectedUnit ||
      memberships.length !== 1 ||
      memberships[0] !== expectedUnit
    ) {
      violations.push(`${entry} non-bootstrap DB census changed; re-measurement required`);
    }
  }

  const partitionScriptNames = new Set(
    partitionScripts
      .map(([scriptName]) => scriptName)
      .filter((scriptName) => dbPartitionScriptNamePattern.test(scriptName)),
  );
  const manifestedUnitNames = new Set(partitionFileNames.map((fileName) => manifest[fileName].executionUnit));
  // Every numbered unit hosted CI executes has to own manifested executable DB
  // entries. A unit that owns none is still started, still pays its own boot and
  // job cost, and would otherwise be invisible to the makespan, the aggregate,
  // and the minimum-unit comparison below.
  for (const scriptName of partitionScriptNames) {
    if (!manifestedUnitNames.has(scriptName)) {
      violations.push(
        `${scriptName} is executed by hosted CI but owns no manifested bootstrap DB file; every numbered ` +
          "execution unit must own manifested executable DB entries",
      );
    }
  }
  for (const scriptName of Object.keys(executionUnitBootBearingCaseCeilings)) {
    if (!partitionScriptNames.has(scriptName)) {
      violations.push(`boot-bearing case ceiling references missing execution unit ${scriptName}`);
    }
  }
  for (const scriptName of partitionScriptNames) {
    if (!(scriptName in executionUnitBootBearingCaseCeilings)) {
      violations.push(`${scriptName} must declare a boot-bearing case ceiling`);
      continue;
    }
    const ceiling = executionUnitBootBearingCaseCeilings[scriptName];
    const observed = partitionFileNames
      .filter((fileName) => manifest[fileName].executionUnit === scriptName)
      .reduce((count, fileName) => count + bootBearingCaseCount(manifest[fileName]), 0);
    if (observed > ceiling) {
      violations.push(`${scriptName} has ${observed} boot-bearing cases, exceeding its declared ceiling of ${ceiling}`);
    }
  }

  for (const scriptName of ["test:unit", "test:fast"]) {
    const command = packageScripts[scriptName];
    if (typeof command !== "string") {
      violations.push(`package.json must publish ${scriptName}`);
      continue;
    }
    const { options } = readVitestInvocation(command, scriptName, violations);
    const excludes = (options.exclude ?? []).map((glob) => globToRegExp(glob.replaceAll("\\", "/")));
    for (const entry of new Set([...manifestedPaths.keys(), ...dbEntries])) {
      if (!excludes.some((pattern) => pattern.test(entry))) {
        violations.push(`${scriptName} must exclude ${entry}`);
      }
    }
  }

  const legacyPath = resolve(testDirectory, "bootstrap-integration.test.ts");
  if (existsSync(legacyPath)) {
    violations.push(`${legacyPath} legacy monolithic bootstrap DB file must be removed`);
  }

  for (const fileName of partitionFileNames) {
    const filePath = resolve(testDirectory, fileName);
    if (!existsSync(filePath)) {
      violations.push(`${filePath} required bootstrap DB partition is missing`);
      continue;
    }
    filesToInspect.push({ filePath, expectedPartition: manifest[fileName] });
  }

  const inspectedFiles = new Set();
  while (filesToInspect.length > 0) {
    const next = filesToInspect.shift();
    if (!next || inspectedFiles.has(next.filePath)) {
      continue;
    }
    inspectedFiles.add(next.filePath);

    const inspection = inspectSource(next.filePath, readFileSync(next.filePath, "utf8"), next.expectedPartition);
    violations.push(...inspection.violations);

    const inspectedFileName = next.filePath.split(/[\\/]/).at(-1);
    for (const testCase of inspection.cases) {
      const existing = discoveredCases.get(testCase.name) ?? [];
      existing.push({ fileName: inspectedFileName, identity: testCase.identity, location: testCase.location });
      discoveredCases.set(testCase.name, existing);
    }

    for (const specifier of inspection.localImports) {
      const importedPath = resolveLocalTestImport(next.filePath, specifier, testDirectory);
      if (importedPath && !inspectedFiles.has(importedPath)) {
        filesToInspect.push({ filePath: importedPath, expectedPartition: null });
      }
    }
  }

  // Executable entry-set derivation: any file the workspace's own vitest
  // configuration would execute, and which reaches the bootstrap harness
  // through its import graph, has to be manifested and scheduled. A new DB test
  // that merely imports the harness is therefore undiscovered until it is
  // actually enrolled, rather than silently running outside every unit.
  for (const entry of bootstrapEntries) {
    if (!manifestedPaths.has(entry)) {
      violations.push(
        `${entry} is an executable test entry that stands up a bootstrap database but is not manifested ` +
          "in any numbered test:db:* execution unit",
      );
    }
  }

  const expectedCases = new Map();
  for (const [fileName, partition] of Object.entries(manifest)) {
    for (const testCase of partition.cases) {
      if (typeof testCase?.name === "string") expectedCases.set(testCase.name, { fileName, testCase });
    }
  }

  for (const [caseName, { fileName: expectedFileName, testCase }] of expectedCases) {
    const enrollments = discoveredCases.get(caseName) ?? [];
    if (enrollments.length === 0) {
      violations.push(
        `missing bootstrap DB case '${caseName}' from ${expectedFileName} in ${manifest[expectedFileName].executionUnit}`,
      );
      continue;
    }
    if (enrollments.length > 1) {
      violations.push(
        `bootstrap DB case '${caseName}' is enrolled ${enrollments.length} times: ${enrollments
          .map(({ location }) => location)
          .join(", ")}`,
      );
    }
    for (const enrollment of enrollments) {
      if (enrollment.fileName !== expectedFileName) {
        violations.push(
          `${enrollment.location} bootstrap DB case '${caseName}' belongs in ${expectedFileName}, not ${enrollment.fileName}`,
        );
      }
      if (typeof testCase.identity === "string" && enrollment.identity !== testCase.identity) {
        violations.push(
          `${enrollment.location} bootstrap DB case '${caseName}' has semantic identity ` +
            `'${enrollment.identity}' but the manifest freezes '${testCase.identity}'; its assertions or the ` +
            "data-profile shapes it runs under changed",
        );
      }
    }
  }

  for (const [caseName, enrollments] of discoveredCases) {
    if (!expectedCases.has(caseName)) {
      for (const enrollment of enrollments) {
        violations.push(`${enrollment.location} unexpected bootstrap DB case '${caseName}'`);
      }
    }
  }

  // ---- schedule model ----
  // The observed topology is every numbered unit hosted CI actually executes,
  // unioned with every unit the manifest assigns files to. A unit missing from
  // either side is a real cost the projection must still carry.
  const observedUnitNames = [...new Set([...partitionScriptNames, ...manifestedUnitNames])].sort(
    compareExecutionUnitNames,
  );
  // Nothing below is derived from a model that failed the closed schema above.
  const schedule = scheduleModelIsUsable
    ? projectExecutionUnitSchedule({
        manifest,
        partitionFileNames,
        observedUnitNames,
        executionUnitBootBearingCaseCeilings,
        requiredBootBearingCapacity: bootCapacityIsUsable ? requiredBootBearingCapacity : 0,
        scheduleModel: validatedScheduleModel,
        measuredOneFewerUnitFloor,
      })
    : unprojectedExecutionUnitSchedule(measuredOneFewerUnitFloor);
  violations.push(...schedule.violations);

  return {
    caseCount: [...discoveredCases.values()].reduce((total, enrollments) => total + enrollments.length, 0),
    expectedCaseCount: expectedCases.size,
    fileCount: partitionFileNames.length,
    inspectedFiles: [...inspectedFiles].sort(),
    partitionUnitCount: partitionScripts.length,
    caseIdentities: Object.fromEntries(
      [...discoveredCases].map(([caseName, enrollments]) => [caseName, enrollments[0]?.identity ?? null]),
    ),
    schedule: {
      units: schedule.units,
      files: schedule.files,
      observedUnitCount: schedule.observedUnitCount,
      minimumUnitCount: schedule.minimumUnitCount,
      effectiveMinimumUnitCount: schedule.effectiveMinimumUnitCount,
      measuredOneFewerUnitFloor: schedule.measuredOneFewerUnitFloor,
      aggregateMs: schedule.aggregateMs,
      aggregateWithOverheadMs: schedule.aggregateWithOverheadMs,
      oneFewerUnit: schedule.oneFewerUnit,
    },
    violations,
  };
}

function formatSeconds(milliseconds) {
  return `${(milliseconds / 1000).toFixed(3)}s`;
}

export function formatBootstrapDbEnrollmentResult(result) {
  if (result.violations.length > 0) {
    return [
      `Platform API bootstrap DB enrollment failed with ${result.violations.length} violation(s):`,
      ...result.violations.map((violation) => `- ${violation}`),
    ].join("\n");
  }

  const { schedule } = result;
  const lines = [
    `Platform API bootstrap DB enrollment passed: ${result.caseCount}/${result.expectedCaseCount} cases across ` +
      `${result.fileCount} files and ${result.partitionUnitCount} execution units; ` +
      `${result.inspectedFiles.length} source files inspected.`,
    `Execution-unit schedule model (reference run ${bootstrapDbScheduleModel.referenceRunId} / ` +
      `${bootstrapDbScheduleModel.referenceJobName} job ${bootstrapDbScheduleModel.referenceJobId}, ` +
      `--maxWorkers=${bootstrapDbScheduleModel.maxWorkersPerExecutionUnit}):`,
  ];

  for (const unit of schedule.units) {
    lines.push(
      `  ${unit.scriptName} makespan ${formatSeconds(unit.makespanMs)} ` +
        `(ceiling ${formatSeconds(bootstrapDbScheduleModel.executionUnitCeilingMs)}) ` +
        `boot-bearing ${unit.bootBearingCaseCount}/${unit.bootBearingCeiling}`,
    );
    for (const fileName of unit.fileNames) {
      const file = schedule.files.find((entry) => entry.fileName === fileName);
      lines.push(`      ${fileName} ${formatSeconds(file.durationMs)} (${file.caseCount} cases)`);
    }
  }

  lines.push(
    `  aggregate sum(unit makespans) ${formatSeconds(schedule.aggregateMs)} + ` +
      `${bootstrapDbScheduleModel.jobOverheadMs / 1000}s job overhead = ` +
      `${formatSeconds(schedule.aggregateWithOverheadMs)} <= ` +
      `${formatSeconds(bootstrapDbScheduleModel.aggregateCeilingMs)}`,
    `  minimumUnitCount ${schedule.minimumUnitCount} observedUnitCount ${schedule.observedUnitCount}`,
  );
  if (!schedule.measuredOneFewerUnitFloor.applied && schedule.effectiveMinimumUnitCount > schedule.minimumUnitCount) {
    lines.push(`  boot-bearing capacity requires ${schedule.effectiveMinimumUnitCount} execution units`);
  }
  if (schedule.measuredOneFewerUnitFloor.applied) {
    lines.push(
      `  measured one-fewer-unit floor applied: ${schedule.measuredOneFewerUnitFloor.reason}; ` +
        `effectiveMinimumUnitCount ${schedule.effectiveMinimumUnitCount}`,
    );
  }

  if (schedule.oneFewerUnit) {
    lines.push(`  one-fewer-unit alternative (${schedule.oneFewerUnit.unitCount} unit(s)), best available assignment:`);
    for (const [index, unit] of schedule.oneFewerUnit.units.entries()) {
      const overCeiling = unit.makespanMs > bootstrapDbScheduleModel.executionUnitCeilingMs;
      lines.push(
        `      unit ${index + 1} makespan ${formatSeconds(unit.makespanMs)}` +
          `${overCeiling ? ` ABOVE the ${formatSeconds(bootstrapDbScheduleModel.executionUnitCeilingMs)} ceiling` : ""}` +
          ` files=[${unit.fileNames.join(", ")}]`,
      );
    }
  }

  return lines.join("\n");
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : null;
if (invokedPath === fileURLToPath(import.meta.url)) {
  const result = checkBootstrapDbEnrollment();
  console.log(formatBootstrapDbEnrollmentResult(result));
  const census = derivePlatformApiDbTestCensus();
  console.log(
    `Platform API DB census: ${census.dbEntries.length} entries = ${census.bootstrapEntries.length} bootstrap + ${census.dbEntries.length - census.bootstrapEntries.length} non-bootstrap; ${census.entries.length} include-selected entries scanned.`,
  );
  if (result.violations.length > 0) {
    process.exitCode = 1;
  }
}
