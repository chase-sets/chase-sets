import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, extname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "@chase-sets/typescript-compiler-api";
import { parseCLI } from "vitest/node";

/**
 * The single authority for which case runs in which file, which file runs in
 * which execution unit, and what each case asserts. It says nothing about how
 * long a case takes: hosted DB CI measures that, and its command and job
 * timeouts bound it.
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
    cases: [
      {
        name: "inline-seed-direct-lease: admin waits for a worker before resetting or advancing",
        identity: "b1a85e70db6d5c19",
      },
      {
        name: "inline-seed-direct-lease: representative sync waits for a projection operation before resetting",
        identity: "61f3672505c0b399",
      },
      {
        name: "inline-seed-direct-lease: all-group drain refuses live same-host reentry until release",
        identity: "2cdc67ed58c39f9e",
      },
      {
        name: "inline-seed-direct-lease: no-groups admin and all-group paths refuse ungrouped runners without writes",
        identity: "483bf45fb8a34efa",
      },
      {
        name: "inline-seed-direct-lease: admin miss times out and never acquires after the holder later expires",
        identity: "670382f4a2d1eda3",
      },
      {
        name: "inline-seed-direct-lease: representative timeout awaits late acquisition and exact-token cleanup",
        identity: "2a75c82440884118",
      },
      {
        name: "inline-seed-direct-lease: admin renewal loss rolls back reset and releases only its exact token",
        identity: "5a86a4367c7afdc4",
      },
      {
        name: "inline-seed-direct-lease: all-group renewal loss rolls back drain and preserves the successor lease",
        identity: "7a9fd1c1ccb397e8",
      },
      {
        name: "payout-fee-console-and-resolve bootstraps every whitelisted value in the production landing profile",
        identity: "5fdb2c0f5f9da735",
      },
      {
        name: "reconciles a queued active public bootstrap after its predecessor fails with partial Commercial Terms history",
        identity: "94ce72ab08826c62",
      },
      {
        name: "serializes two concurrent full production-like API host bootstraps with a database advisory lock",
        identity: "6d1a3765438bca21",
      },
      {
        name: "limits and reconciles every production-like seed context against current-code state",
        identity: "966f6698a81c2530",
      },
      {
        name: "upgrades legacy published Display Templates through the not-empty Catalog reconciliation path",
        identity: "5e70303e4e6d3421",
      },
      {
        name: "proves the reviewed projection guard fails at User, then resumes a full retained Identity seed",
        identity: "90b195ccf8bfe4d8",
      },
      {
        name: "keeps every representative Identity creation event count stable on an ordinary day-after bootstrap",
        identity: "5faa4bae78495bc7",
      },
      {
        name: "rejects a conflicting retained representative Account profile with actionable detail",
        identity: "22153693f009807d",
      },
      {
        name: "rejects a conflicting retained representative User profile with actionable detail",
        identity: "d76b1ce3679034a0",
      },
      {
        name: "rejects a conflicting retained representative Shipping Address profile with actionable detail",
        identity: "de799f65824dcee1",
      },
      {
        name: "publishes the existing 85-Product bootstrap profile atomically through context and replaces all six consumer tables",
        identity: "386485c55a2d39db",
      },
      {
        name: "resumes the real representative commerce command after offer acceptance without duplicate creation events",
        identity: "e8d00848b4304bfc",
      },
    ],
  },
  "authoritative-seed-resume-core.db.test.ts": {
    executionUnit: "test:db:1",
    databaseSuffix: "platform_api_authoritative_seed_resume_core",
    cases: [
      {
        name: "derives the exact active and source-only seed universe for every host profile",
        identity: "d81e26884f288aba",
      },
      {
        name: "retained-state phase one: completes the first scenario-seed boot and proves all three same-boot repeats append nothing",
        identity: "9e25aef167dc384f",
      },
      {
        name: "retained-state phase two: proves ordinary boot two appends nothing on the retained phase-one database",
        identity: "7f15f8f3385162c4",
      },
    ],
  },
  "authoritative-seed-resume-reconciliation.db.test.ts": {
    executionUnit: "test:db:2",
    databaseSuffix: "platform_api_authoritative_seed_resume_reconciliation",
    cases: [
      {
        name: "reconciles every inspecting scenario-seed context to its frozen identity corpus and active state",
        identity: "d1e474edc128ab82",
      },
      {
        name: "enumerates stream-sourced seed-state coverage from the runtime mount list",
        identity: "944a32d056bf4f61",
      },
    ],
  },
  "connector-mount-gate-isolation.db.test.ts": {
    executionUnit: "test:db:1",
    databaseSuffix: "connector_composed_7993",
    cases: [
      {
        name: "connector-context-free-bound-settlement: real composed route/Postgres atomicity at success",
        identity: "8e6da445d63de885",
      },
      {
        name: "connector-context-free-bound-settlement: real composed route/Postgres atomicity at run-append",
        identity: "dc78ebf502f34d74",
      },
      {
        name: "connector-context-free-bound-settlement: real composed route/Postgres atomicity at projection",
        identity: "ec452b4eda143648",
      },
      {
        name: "connector-context-free-bound-settlement: real composed route/Postgres atomicity at receipt",
        identity: "2c16372bc3e4e36b",
      },
      {
        name: "connector-context-free-bound-settlement: real composed route/Postgres atomicity at missing-origin",
        identity: "a78a2edc4b5ba59c",
      },
      {
        name: "connector-heartbeat-pause-composed: registration and pairing deny principal substitution; a missed poll opens one fenced hold",
        identity: "d3292252671d8b4b",
      },
      {
        name: "connector-feed-audit-completeness: one safe row per success/refusal, verified identities only",
        identity: "1c52c83b94b7148c",
      },
      {
        name: "classifies raw exceptions without leaking their sentinel into responses, audit, logs or events",
        identity: "c32e8f3114e13a9f",
      },
      {
        name: "audits every OAuth refusal and malformed transport once with unresolved identity",
        identity: "f4325e300b6b29b5",
      },
      {
        name: "audits detail, unpair, repeat cleanup and refused authorize/revoke without trusting route identity",
        identity: "f239ff43a5fed707",
      },
    ],
  },
  "bootstrap-lock-contention.db.test.ts": {
    executionUnit: "test:db:1",
    databaseSuffix: "platform_api_bootstrap_lock_contention",
    cases: [
      {
        name: "pins the existing namespace and auth database across profiles and releases",
        identity: "ad976356b2912639",
      },
      {
        name: "standalone seeds acquire L, while caller-held seeds never acquire or release it twice",
        identity: "b48e834f7351386f",
      },
      {
        name: "real bootstrap holds L through every admin phase and a killed bootstrap frees L",
        identity: "fdca859603f42881",
      },
      {
        name: "recovers when bootstrap-touched table locks release within the retry budget",
        identity: "bf6e839e420caad8",
      },
      {
        name: "fails closed when bootstrap-touched table locks exhaust the retry budget",
        identity: "d18b9e8333f5c0e7",
      },
      {
        name: "isolates partition databases and bootstrap advisory locks",
        identity: "c31f3a59baae1188",
      },
    ],
  },
  "seed-command-full-pools.db.test.ts": {
    executionUnit: "test:db:1",
    databaseSuffix: "platform_api_seed_command_full_pools",
    cases: [
      {
        name: "completes representative commerce seeds, projections, fan-outs and post-state",
        identity: "461226b7d876abba",
      },
      {
        name: "completes admin-QA fixtures and retains their seeded identity post-state",
        identity: "9e7b99abfd2756ab",
      },
    ],
  },
  "bootstrap-scenario.db.test.ts": {
    executionUnit: "test:db:1",
    databaseSuffix: "platform_api_bootstrap_scenario",
    cases: [
      {
        name: "exposes the Offer payment consent policy in the console without enabling enforcement on revision",
        identity: "7c0a8c061ac47f5e",
      },
      {
        name: "boots with context-owned pools and replays cross-context projections",
        identity: "314ee3d936f46ca9",
      },
      {
        name: "revokes agent-owned saved instruments through the composed OAuth route with a valid audit context",
        identity: "d4f92c858dc82bee",
      },
      {
        name: "signs a person out through the composed host by their own session token, whether or not they can still act",
        identity: "260b1ba6efd8693e",
      },
      {
        name: "records context schema migrations once during concurrent bootstrap",
        identity: "1933a0cb13528aee",
      },
    ],
  },
  "catalog-seed-aggregate-state.db.test.ts": {
    executionUnit: "test:db:1",
    databaseSuffix: "platform_api_catalog_seed_aggregate_state",
    cases: [
      {
        name: "reconciles all required aggregates for a clean scenario-seed-only module seed",
        identity: "171a60b463165ad5",
      },
      {
        name: "does not re-author unchanged Product Measures facts on scenario-seed repeat",
        identity: "119d53278b4453d7",
      },
      {
        name: "NC-1 resumes an undrained Dimension seed without duplicate creation",
        identity: "ddeee7bac7384389",
      },
      {
        name: "NC-2 resumes a Component committed at created version one across two ordinary boots",
        identity: "d6b487fe4780b81f",
      },
      {
        name: "NC-3 restores lagging projections without re-authoring active aggregates",
        identity: "5370dfdb151548b6",
      },
      {
        name: "rebuilds lost Catalog Item projections from retained streams without appending item events",
        identity: "d13e8aaa5d473b16",
      },
      {
        name: "NC-4 ignores populated containers when required aggregates have zero events",
        identity: "31ea7ebe99c1ec04",
      },
      {
        name: "NC-5a repairs a draft partial aggregate rather than skipping it",
        identity: "da4c8d1fc71a5c6b",
      },
      {
        name: "NC-5b rejects conflicting retained identity metadata on both boots",
        identity: "220cd5f763d298b2",
      },
      {
        name: "NC-5c rejects a terminal retained aggregate on both boots",
        identity: "547ba56539985bfc",
      },
    ],
  },
  "bootstrap-shared-seed-command.db.test.ts": {
    executionUnit: "test:db:2",
    databaseSuffix: "platform_api_bootstrap_shared_seed_command",
    cases: [
      {
        name: "boots every non-production profile on one shared max-one seed command pool",
        identity: "f92a3b265dc5393c",
      },
    ],
  },
  "inventory-seed-resume.db.test.ts": {
    executionUnit: "test:db:1",
    databaseSuffix: "platform_api_inventory_seed_resume",
    cases: [
      {
        name: "reseeds inventory after its truncated UNLOGGED projections without duplicate creation",
        identity: "6b4fbd21e9a4880f",
      },
      {
        name: "appends events only on the first of three same-boot inventory and checkout seed invocations",
        identity: "f09e6699004ac449",
      },
      {
        name: "resumes inventory after only its first storage-location create commits",
        identity: "0d059da8303ae139",
      },
      {
        name: "resumes an archived storage location committed before its archive step",
        identity: "597eb7dc4a18c8b5",
      },
      {
        name: "resumes a checkout cart holding only one of its two seeded lines",
        identity: "f3155e3cb1781a2d",
      },
      {
        name: "fails closed on conflicting retained inventory identity metadata",
        identity: "895e421b90015a85",
      },
      {
        name: "fails closed on a terminal retained inventory aggregate",
        identity: "6d60dbe299c65cf1",
      },
      {
        name: "keeps ordinary duplicate-create rejection unchanged for non-seed commands",
        identity: "8d77b03c11922fda",
      },
    ],
  },
  "catalog-seed-interruption-resume.db.test.ts": {
    executionUnit: "test:db:2",
    databaseSuffix: "platform_api_catalog_seed_interruption_resume",
    cases: [
      {
        name: "resumes after Dimensions under scenario-seed and production-like profiles",
        identity: "b006b495c2b4a662",
      },
      {
        name: "resumes after Fields under scenario-seed and production-like profiles",
        identity: "13b82872bb3ba0b8",
      },
      {
        name: "resumes after Reference Data under scenario-seed and production-like profiles",
        identity: "3cfe7d19f03127f2",
      },
      {
        name: "resumes after Components under scenario-seed and production-like profiles",
        identity: "7ef841ec166b46d3",
      },
      {
        name: "resumes after Blueprints under scenario-seed and production-like profiles",
        identity: "9a1c524b0483b012",
      },
      {
        name: "resumes after the final Category under scenario-seed and production-like profiles",
        identity: "cb5ecec3a418a82a",
      },
      {
        name: "resumes mid catalog.component.created under scenario-seed and production-like profiles",
        identity: "ea939096e104ab7e",
      },
      {
        name: "keeps the required aggregate set equal to the base aggregate streams authored by the seed",
        identity: "2be8f4782fdbd9eb",
      },
      {
        name: "preserves duplicate CreateDimension rejection through the non-seed command handler",
        identity: "b21990765232df57",
      },
    ],
  },
  "authoritative-seed-resume-recovery.db.test.ts": {
    executionUnit: "test:db:1",
    databaseSuffix: "platform_api_authoritative_seed_resume_recovery",
    cases: [
      {
        name: "keeps a cancelled resolution-bearing seed request incomplete and does not silently repair it",
        identity: "c662ef0bca043f4d",
      },
      {
        name: "recreates only a missing review-eligible payment after a sibling payment has completed",
        identity: "f8f1a32ce11cba13",
      },
      {
        name: "does not re-author Settlement while its payout projection lags the stream",
        identity: "f114e0d075fdd3d5",
      },
      {
        name: "resumes every converted context after its UNLOGGED guard projections are truncated",
        identity: "ad66ca093c2dd67c",
      },
      {
        name: "accepts a seeded resolution after the real deadline sweep advances it to closed",
        identity: "239017ea7d81b577",
      },
    ],
  },
  "settlement-label-postage-deferral.db.test.ts": {
    executionUnit: "test:db:2",
    databaseSuffix: "platform_api_settlement_postage_deferral",
    cases: [
      {
        name: "retains fresh full-drain source history through true-mode re-entry and reconciliation until worker activation",
        identity: "38773b537b7dab08",
      },
    ],
  },
});

// DB test entries that never stand up a bootstrap database, and the unit that
// runs each one. Discovery never extends this list; a new entry is added here.
export const platformApiNonBootstrapDbCensus = Object.freeze({
  entries: {
    "__tests__/large-cart-checkout.db.test.ts": "test:db:2",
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
 * go unnoticed just because nothing declares it.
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

function validateManifestShape(manifest) {
  const violations = [];
  const allowedPartitionKeys = new Set(["executionUnit", "databaseSuffix", "cases"]);
  const allowedCaseKeys = new Set(["name", "identity"]);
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
      if (typeof testCase.identity !== "string" || !caseIdentityPattern.test(testCase.identity)) {
        violations.push(
          `${fileName} case ${caseLabel} must declare a frozen ${caseIdentityDigestLength}-character identity value`,
        );
      }
    }
  }

  return violations;
}

// ---------------------------------------------------------------------------

export function checkBootstrapDbEnrollment({
  platformApiRoot,
  manifest = bootstrapDbEnrollmentManifest,
  nonBootstrapCensus = platformApiProductDbProofCensus,
} = {}) {
  const root = platformApiRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const testDirectory = resolve(root, "__tests__");
  const violations = [];
  const discoveredCases = new Map();
  const filesToInspect = [];
  let packageScripts = {};

  violations.push(...validateManifestShape(manifest));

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
          "numbered test:db:<number> execution unit",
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
      violations.push(`${entry} does not match the non-bootstrap DB census`);
    }
  }

  const partitionScriptNames = new Set(
    partitionScripts
      .map(([scriptName]) => scriptName)
      .filter((scriptName) => dbPartitionScriptNamePattern.test(scriptName)),
  );
  const manifestedUnitNames = new Set(partitionFileNames.map((fileName) => manifest[fileName].executionUnit));
  // Hosted CI starts every numbered unit, so one that owns no manifested file
  // only adds a boot.
  for (const scriptName of partitionScriptNames) {
    if (!manifestedUnitNames.has(scriptName)) {
      violations.push(
        `${scriptName} is executed by hosted CI but owns no manifested bootstrap DB file; every numbered ` +
          "execution unit must own manifested executable DB entries",
      );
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
  // through its import graph, has to be manifested. A new DB test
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

  return {
    caseCount: [...discoveredCases.values()].reduce((total, enrollments) => total + enrollments.length, 0),
    expectedCaseCount: expectedCases.size,
    fileCount: partitionFileNames.length,
    inspectedFiles: [...inspectedFiles].sort(),
    partitionUnitCount: partitionScripts.length,
    caseIdentities: Object.fromEntries(
      [...discoveredCases].map(([caseName, enrollments]) => [caseName, enrollments[0]?.identity ?? null]),
    ),
    violations,
  };
}

export function formatBootstrapDbEnrollmentResult(result) {
  if (result.violations.length > 0) {
    return [
      `Platform API bootstrap DB enrollment failed with ${result.violations.length} violation(s):`,
      ...result.violations.map((violation) => `- ${violation}`),
    ].join("\n");
  }

  return (
    `Platform API bootstrap DB enrollment passed: ${result.caseCount}/${result.expectedCaseCount} cases across ` +
    `${result.fileCount} files and ${result.partitionUnitCount} execution units; ` +
    `${result.inspectedFiles.length} source files inspected.`
  );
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
