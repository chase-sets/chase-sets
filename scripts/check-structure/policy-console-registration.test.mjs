import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "../lib/repo.mjs";
import {
  findPolicyConsoleRegistrationViolations,
  findPolicyDeclarations,
  findRegisteredPolicyNames,
  isPolicyDeclarationGuardedFile,
  policyConsoleCrossContextRegistrationFile,
  policyConsoleOwnRegistrationFile,
  readPolicyDeclarationGuardSources,
} from "./policy-console-registration.mjs";
import { policyConsoleRegistrationExceptions } from "./policy-console-registration-exceptions.mjs";

const probeFile = "bounded-contexts/settlement/features/probe/domain/policy.ts";
const exceptionListFile = "scripts/check-structure/policy-console-registration-exceptions.mjs";

const registeredCrossContextSource = `
export const registeredCrossContextPolicy: PolicyDefinition<ProbeValue> = definePolicy({
  policyKey: "settlement.registered-probe",
});
`;
const registeredOwnSource = `
export const registeredOwnPolicy = definePolicy({ policyKey: "platform-operations.registered-probe" });
`;

const settlementSourceFile = "bounded-contexts/settlement/support/runtime-support/policy-console-source.ts";
const registeredCrossContextFile = "bounded-contexts/settlement/features/registered/domain/policy.ts";
const registeredOwnFile = "bounded-contexts/platform-operations/features/registered/domain/policy.ts";
const settlementCall =
  "createSettlementPolicyConsoleSource(settlementPool, () => readPolicyConsoleWritePort(runtime?.services.settlement))";
const consolePortSpread = "...(policyConsoleCrossContext ? { policyConsoleCrossContext } : {})";
const pricingPortProjection = `...(pricingHostPorts
        ? {
            commercialTermsResolver: pricingHostPorts.commercialTermsResolver,
            channelConnectionIdentityReader: pricingHostPorts.channelConnectionIdentityReader,
            ...(pricingHostPorts.sellerMarketEvidenceSubjects
              ? { sellerMarketEvidenceSubjects: pricingHostPorts.sellerMarketEvidenceSubjects }
              : {}),
            ...(pricingHostPorts.sellerMarketNames ? { sellerMarketNames: pricingHostPorts.sellerMarketNames } : {}),
            ...(pricingHostPorts.channelUnitsSoldTogether
              ? { channelUnitsSoldTogether: pricingHostPorts.channelUnitsSoldTogether }
              : {}),
          }
        : {})`;

function replaceSource(sources, file, before, after) {
  const record = sources.find(({ relativePath }) => relativePath === file);
  expect(record.source.split(before)).toHaveLength(2);
  return sources.map((source) =>
    source === record ? { ...source, source: source.source.replace(before, after) } : source,
  );
}

function consoleSources({ crossContext = ["registeredCrossContextPolicy"], own = ["registeredOwnPolicy"] } = {}) {
  function imports(names, registeredName) {
    return names
      .map((name) => /^\w+/.exec(name)?.[0])
      .map((name) => {
        const module =
          name === registeredName ? "../../features/registered/domain/policy" : "../../features/probe/domain/policy";
        return `import { ${name} } from "${module}";`;
      })
      .join("\n");
  }
  return [
    {
      relativePath: policyConsoleCrossContextRegistrationFile,
      source: `
        import { createSettlementPolicyConsoleSource } from "@chase-sets/settlement/server";
        export function createPlatformApiHost(options) {
          const settlementPool = getPlatformApiPool(options.pools.settlement);
          const policyConsoleCrossContextSources = [
            ${settlementCall},
          ].filter((source) => source !== undefined);
          const policyConsoleCrossContext =
            policyConsoleCrossContextSources.length > 0 ? { sources: policyConsoleCrossContextSources } : undefined;
          runtime = createApiHost(apiContextRegistry, "platform-api", {
            hostPorts: { ...(policyConsoleCrossContext ? { policyConsoleCrossContext } : {}) },
          });
        }
      `,
    },
    {
      relativePath: "bounded-contexts/settlement/server.ts",
      source: 'export { createSettlementPolicyConsoleSource } from "./support/runtime-support/policy-console-source";',
    },
    {
      relativePath: settlementSourceFile,
      source: `
        ${imports(crossContext, "registeredCrossContextPolicy")}
        export function createSettlementPolicyConsoleSource(db, getPolicies) {
          if (!db) return undefined;
          return {
            contextName: "settlement",
            db,
            definitions: [
              ${crossContext.join(",\n              ")},
            ],
            write: lazyPolicyConsoleWritePort(getPolicies),
          };
        }
        const publicPolicySource = { definitions: [mentionedOnlyPolicy] };
      `,
    },
    {
      relativePath: policyConsoleOwnRegistrationFile,
      source: `
        ${imports(own, "registeredOwnPolicy")}
        export function createPlatformOperationsServices() {
          const ownPolicyDefinitions = [
            ${own.join(",\n            ")},
          ] as unknown as readonly PolicyDefinition<JsonValue>[];
        }
      `,
    },
    {
      relativePath: registeredCrossContextFile,
      source: registeredCrossContextSource,
    },
    {
      relativePath: registeredOwnFile,
      source: registeredOwnSource,
    },
  ];
}

function check(extraSources, { exceptions = [], ...registration } = {}) {
  return findPolicyConsoleRegistrationViolations([...consoleSources(registration), ...extraSources], { exceptions });
}

const declarationForms = [
  {
    form: "plain constant",
    symbol: "plainProbePolicy",
    source: `
export const plainProbePolicy = definePolicy({
  policyKey: "settlement.plain-probe",
});
`,
  },
  {
    form: "annotated constant",
    symbol: "annotatedProbePolicy",
    source: `
export const annotatedProbePolicy: PolicyDefinition<Readonly<{ limit: number; halted: boolean }>> =
  definePolicy({
    policyKey: "settlement.annotated-probe",
  });
`,
  },
  {
    form: "factory",
    symbol: "factoryProbePolicy",
    source: `
const PROBE_SCHEMA_SUMMARY = "{ limit: integer }";

export function factoryProbePolicy(accountId: string): PolicyDefinition<ProbeValue> {
  const normalizedAccountId = normalizeAccountId(accountId);
  return definePolicy({
    policyKey: \`settlement.factory-probe.\${normalizedAccountId}\`,
    schemaSummary: PROBE_SCHEMA_SUMMARY,
  });
}
`,
  },
  {
    form: "nested type argument",
    symbol: "nestedProbePolicy",
    source: `
export const nestedProbePolicy = definePolicy<Readonly<{ approvedConsentVersion: string | null }>>({
  policyKey: "settlement.nested-probe",
});
`,
  },
  {
    form: "type argument that spans lines",
    symbol: "multiLineProbePolicy",
    source: `
export const multiLineProbePolicy = definePolicy<
  Readonly<{
    decode: (raw: JsonValue) => Readonly<Record<string, number>>;
    limit: number;
  }>
>({
  policyKey: "settlement.multi-line-probe",
});
`,
  },
];

describe("policy console registration guard", () => {
  describe("the repository", () => {
    const sources = readPolicyDeclarationGuardSources({ repoRoot });
    const result = findPolicyConsoleRegistrationViolations(sources);
    const symbols = result.declarations.map(({ symbol }) => symbol);

    it("reports no violation", () => {
      expect(result.violations).toEqual([]);
    });

    it("registers the six policies that had no authoring path, without excepting them", () => {
      const registered = new Set(result.registered.map(({ symbol }) => symbol));
      const excepted = new Set(policyConsoleRegistrationExceptions.map(({ symbol }) => symbol));
      for (const symbol of [
        "riskAlertThresholdPolicy",
        "walletAdjustmentLimitsPolicy",
        "walletAdjustmentControlsPolicy",
        "accountLinkageFlagPolicy",
        "bulkRepriceIngestionPolicy",
        "marketplaceListingBulkPriceUpdatePolicy",
      ]) {
        expect(registered.has(symbol), `${symbol} is registered`).toBe(true);
        expect(excepted.has(symbol), `${symbol} is not excepted`).toBe(false);
      }
    });

    it.each([
      ["cardAuthenticationPolicy", "payments"],
      ["marketplaceListingReportAutoUnlistPolicy", "marketplace"],
      ["queryVocabularyPolicy", "discovery"],
      ["shippingRatesPolicy", "ordering"],
    ])("registers %s from %s without excepting it", (symbol, owner) => {
      expect(result.registered).toContainEqual(
        expect.objectContaining({ symbol, file: expect.stringContaining(`bounded-contexts/${owner}/`) }),
      );
      expect(policyConsoleRegistrationExceptions.map((exception) => exception.symbol)).not.toContain(symbol);
    });

    // The inventory is the omission check: a declaration the scanner misses
    // lowers the first number, and one counted twice breaks the uniqueness
    // assertion. A change that adds or removes a declaration updates the
    // numbers with its registration or exception.
    it("counts every declaration once, as registered or excepted", () => {
      expect(new Set(symbols).size).toBe(symbols.length);
      expect(symbols.filter((symbol) => symbol === "marketplaceOfferPaymentConsentPolicy")).toHaveLength(1);
      expect({
        declarations: result.declarations.length,
        registered: result.registered.length,
        excepted: result.excepted.length,
      }).toEqual({ declarations: 59, registered: 48, excepted: 11 });
      expect(result.excepted).toHaveLength(policyConsoleRegistrationExceptions.length);
    });

    it("does not credit Discovery's policy when only Payments registers it", () => {
      const withoutDiscovery = replaceSource(
        sources,
        policyConsoleCrossContextRegistrationFile,
        "    createDiscoveryPolicyConsoleSource(discoveryPool, () => readPolicyConsoleWritePort(runtime?.services.discovery)),",
        "",
      );
      const paymentsFile = "bounded-contexts/payments/support/runtime-support/policy-console-source.ts";
      const moved = replaceSource(
        replaceSource(
          withoutDiscovery,
          paymentsFile,
          "export function createPaymentsPolicyConsoleSource",
          'import { queryVocabularyPolicy } from "@chase-sets/discovery/server";\nexport function createPaymentsPolicyConsoleSource',
        ),
        paymentsFile,
        "definitions: [walletFundingLimitsPolicy, walletFundingAccountLimitsPolicy, cardAuthenticationPolicy]",
        "definitions: [walletFundingLimitsPolicy, walletFundingAccountLimitsPolicy, cardAuthenticationPolicy, queryVocabularyPolicy]",
      );
      const checked = findPolicyConsoleRegistrationViolations(moved);

      expect(checked.registered).toEqual(result.registered.filter(({ symbol }) => symbol !== "queryVocabularyPolicy"));
      expect(checked.excepted).toEqual(result.excepted);
      expect(checked.violations).toEqual([
        expect.stringContaining("policy declaration queryVocabularyPolicy is neither registered"),
        expect.stringContaining("registered policy queryVocabularyPolicy is not declared by payments"),
      ]);
    });

    const discoverySourceFile = "bounded-contexts/discovery/support/runtime-support/policy-console-source.ts";
    const discoveryDefinitionFile = "bounded-contexts/discovery/features/search/domain/query-vocabulary-policy.ts";
    const discoveryModule = "../../features/search/domain/query-vocabulary-policy";
    const discoveryImport = `import { queryVocabularyPolicy } from "${discoveryModule}";`;

    it.each([
      [
        "an alias of a Payments policy",
        'import { cardAuthenticationPolicy as queryVocabularyPolicy } from "@chase-sets/payments/server";',
      ],
      [
        "the wrong file in the same context",
        'import { queryVocabularyPolicy } from "../../features/search/domain/query-vocabulary";',
      ],
      ["a barrel", 'import { queryVocabularyPolicy } from "../../server";'],
      [
        "the wrong exported name in the correct file",
        `import { decodeQueryVocabulary as queryVocabularyPolicy } from "${discoveryModule}";`,
      ],
      ["a type-only clause", `import type { queryVocabularyPolicy } from "${discoveryModule}";`],
      ["a type-only specifier", `import { type queryVocabularyPolicy } from "${discoveryModule}";`],
      ["a local replacement", "const queryVocabularyPolicy = {};"],
    ])("does not credit Discovery's policy with %s", (_shape, replacement) => {
      const modified = replaceSource(sources, discoverySourceFile, discoveryImport, replacement);
      const checked = findPolicyConsoleRegistrationViolations(modified);

      expect(checked.registered).toEqual(result.registered.filter(({ symbol }) => symbol !== "queryVocabularyPolicy"));
      expect(checked.excepted).toEqual(result.excepted);
      expect(checked.violations).toEqual([
        expect.stringContaining("policy declaration queryVocabularyPolicy is neither registered"),
        expect.stringMatching(/registered policy (?:name )?queryVocabularyPolicy/),
      ]);
    });

    it("credits a direct value alias of the exact Discovery declaration", () => {
      const modified = replaceSource(
        replaceSource(
          sources,
          discoverySourceFile,
          discoveryImport,
          `import { queryVocabularyPolicy as vocabulary } from "${discoveryModule}";`,
        ),
        discoverySourceFile,
        "definitions: [queryVocabularyPolicy]",
        "definitions: [vocabulary]",
      );
      expect(findPolicyConsoleRegistrationViolations(modified)).toEqual(result);
    });

    it.each([
      [discoverySourceFile, "  getPolicies: ", "  queryVocabularyPolicy: unknown,\n  getPolicies: "],
      [discoveryDefinitionFile, "export const queryVocabularyPolicy", "const queryVocabularyPolicy"],
    ])(
      "does not credit an import shadowed in the adapter or absent from the module's exports (%s)",
      (file, before, after) => {
        const checked = findPolicyConsoleRegistrationViolations(replaceSource(sources, file, before, after));
        expect(checked.registered).toEqual(
          result.registered.filter(({ symbol }) => symbol !== "queryVocabularyPolicy"),
        );
        expect(checked.violations).toEqual([
          expect.stringContaining("policy declaration queryVocabularyPolicy is neither registered"),
          expect.stringContaining("registered policy queryVocabularyPolicy must be a direct value import"),
        ]);
      },
    );

    it.each([
      ['options.pools["commercial-terms"]', "options.pools['commercial-terms']"],
      ['runtime?.services["public-presence"]', "runtime?.services['public-presence']"],
    ])("accepts equivalent quotes for %s", (original, replacement) => {
      const modified = replaceSource(sources, policyConsoleCrossContextRegistrationFile, original, replacement);
      expect(findPolicyConsoleRegistrationViolations(modified)).toEqual(result);
    });

    function expectCrossContextWiringRejected(modified) {
      const checked = findPolicyConsoleRegistrationViolations(modified);
      const own = result.registered.filter(({ file }) => file.startsWith("bounded-contexts/platform-operations/"));
      const crossContext = result.registered.filter((declaration) => !own.includes(declaration));
      expect(crossContext).toHaveLength(43);
      expect(checked.registered).toEqual(own);
      expect(checked.excepted).toEqual(result.excepted);
      expect(checked.violations).toHaveLength(44);
      expect(checked.violations).toEqual(
        expect.arrayContaining([
          expect.stringContaining("no composed owner policy console sources found"),
          ...crossContext.map(({ symbol }) =>
            expect.stringContaining("policy declaration " + symbol + " is neither registered"),
          ),
        ]),
      );
    }

    it.each([
      ["an explicit property", "policyConsoleCrossContext: undefined,"],
      [
        "a conditional spread with a computed key",
        '...(pricingPool ? { ["policyConsoleCrossContext"]: undefined } : {}),',
      ],
      ["an opaque spread", "...options.hostPorts,"],
    ])("rejects %s after the recognized console port spread", (_shape, override) => {
      const original = consolePortSpread + ",";
      expectCrossContextWiringRejected(
        replaceSource(sources, policyConsoleCrossContextRegistrationFile, original, original + "\n      " + override),
      );
    });

    it("keeps the console registration after the Pricing bundle is mutated or gains a field", () => {
      const mutated = replaceSource(
        sources,
        policyConsoleCrossContextRegistrationFile,
        '  runtime = createApiHost(apiContextRegistry, "platform-api", {',
        '  if (pricingHostPorts) Object.assign(pricingHostPorts, { policyConsoleCrossContext: undefined });\n  runtime = createApiHost(apiContextRegistry, "platform-api", {',
      );
      expect(findPolicyConsoleRegistrationViolations(mutated)).toEqual(result);
      expectCrossContextWiringRejected(
        replaceSource(
          mutated,
          policyConsoleCrossContextRegistrationFile,
          pricingPortProjection,
          "...(pricingHostPorts ?? {})",
        ),
      );
      const extendedBundle = replaceSource(
        sources,
        "bounded-contexts/pricing/support/runtime-support/host-ports.ts",
        "  return {",
        "  return {\n    policyConsoleCrossContext: undefined,",
      );
      expect(findPolicyConsoleRegistrationViolations(extendedBundle)).toEqual(result);
    });

    it("rejects an outer hostPorts overwrite", () => {
      expectCrossContextWiringRejected(
        replaceSource(
          sources,
          policyConsoleCrossContextRegistrationFile,
          pricingPortProjection + ",\n    },",
          pricingPortProjection + ",\n    },\n    ...{ hostPorts: {} },",
        ),
      );
    });

    it("runs inside check:structure", () => {
      const runSource = readFileSync(path.join(repoRoot, "scripts/check-structure/run.mjs"), "utf8");
      expect(runSource).toContain('from "./policy-console-registration.mjs"');
      expect(runSource).toContain(
        "const policyConsoleRegistrationResult = validatePolicyConsoleRegistration({ repoRoot });",
      );
      expect(runSource).toContain("violations.push(...policyConsoleRegistrationResult.violations);");
    });
  });

  describe("an unregistered, unexcepted declaration", () => {
    it.each(declarationForms)("fails for a $form, naming file and symbol", ({ symbol, source }) => {
      const result = check([{ relativePath: probeFile, source }]);

      expect(result.declarations.map((declaration) => declaration.symbol)).toContain(symbol);
      expect(result.violations).toHaveLength(1);
      expect(result.violations[0]).toContain(`${probeFile}:`);
      expect(result.violations[0]).toContain(`policy declaration ${symbol} is neither registered`);
    });

    it.each(declarationForms)("passes for a $form once it is registered", ({ symbol, source }) => {
      const result = check([{ relativePath: probeFile, source }], {
        crossContext: ["registeredCrossContextPolicy", symbol],
      });

      expect(result.violations).toEqual([]);
      expect(result.registered.map((declaration) => declaration.symbol)).toContain(symbol);
    });

    it.each(declarationForms)("passes for a $form with a reasoned exception", ({ symbol, source }) => {
      const result = check([{ relativePath: probeFile, source }], {
        exceptions: [{ file: probeFile, symbol, reason: "Authored on its own admin surface." }],
      });

      expect(result.violations).toEqual([]);
      expect(result.excepted.map((declaration) => declaration.symbol)).toEqual([symbol]);
    });

    it("reports the line of the declaration", () => {
      const result = check([
        { relativePath: probeFile, source: "\n\n\nexport const lateProbePolicy = definePolicy({});\n" },
      ]);

      expect(result.violations).toEqual([
        expect.stringContaining(`${probeFile}:4: policy declaration lateProbePolicy`),
      ]);
    });

    it("reads the own registration list as well as the cross-context arrays", () => {
      const result = check(
        [
          {
            relativePath: probeFile.replace("settlement", "platform-operations"),
            source: "export const ownedProbePolicy = definePolicy({});\n",
          },
        ],
        {
          own: ["registeredOwnPolicy", "ownedProbePolicy"],
        },
      );

      expect(result.violations).toEqual([]);
    });
  });

  describe("the exception list", () => {
    const source = "export const exceptedProbePolicy = definePolicy({});\n";
    const exception = { file: probeFile, symbol: "exceptedProbePolicy", reason: "Authored on its own admin surface." };

    it("fails for an exception whose declaration no longer exists", () => {
      const result = check([], { exceptions: [exception] });

      expect(result.violations).toEqual([
        `${exceptionListFile}: exception for exceptedProbePolicy in ${probeFile} matches no definePolicy declaration; delete the stale entry`,
      ]);
    });

    it("fails for an exception whose declaration moved to another file", () => {
      const result = check([{ relativePath: probeFile.replace("probe", "moved"), source }], {
        exceptions: [exception],
      });

      expect(result.violations).toHaveLength(2);
      expect(result.violations.join("\n")).toContain("matches no definePolicy declaration");
      expect(result.violations.join("\n")).toContain("policy declaration exceptedProbePolicy is neither registered");
    });

    it("fails for an exception whose declaration is now registered", () => {
      const result = check([{ relativePath: probeFile, source }], {
        crossContext: ["registeredCrossContextPolicy", "exceptedProbePolicy"],
        exceptions: [exception],
      });

      expect(result.violations).toEqual([
        `${exceptionListFile}: exception for exceptedProbePolicy in ${probeFile} is now registered in the platform policy console; delete the entry`,
      ]);
    });

    it.each([[""], ["   "], [undefined]])("fails for an exception with an empty reason (%j)", (reason) => {
      const result = check([{ relativePath: probeFile, source }], { exceptions: [{ ...exception, reason }] });

      expect(result.violations).toEqual([
        `${exceptionListFile}: exception for exceptedProbePolicy in ${probeFile} has an empty reason; say where the policy is authored instead`,
      ]);
    });

    it("fails for an exception listed twice", () => {
      const result = check([{ relativePath: probeFile, source }], { exceptions: [exception, exception] });

      expect(result.violations).toEqual([expect.stringContaining("is listed more than once")]);
    });

    it("gives every reviewed exception a reason", () => {
      for (const { reason } of policyConsoleRegistrationExceptions) {
        expect(reason.trim().length).toBeGreaterThan(20);
      }
    });
  });

  describe("the scanner", () => {
    it("does not count the shared machinery's own function, imports, or prose", () => {
      const { declarations, violations } = findPolicyDeclarations({
        relativeFile: "infrastructure/platform-policy/define-policy.ts",
        content: `
import { definePolicy, type PolicyDefinition } from "@chase-sets/platform-policy/define-policy";

/**
 * Bounds live with the file that calls definePolicy(...) for the value.
 */
// A policy's owning file is anything that calls \`definePolicy(\`.
export function definePolicy<Value>(config: DefinePolicyConfig<Value>): PolicyDefinition<Value> {
  return Object.freeze(config);
}
export type Declared = ReturnType<typeof definePolicy>;
`,
      });

      expect(declarations).toEqual([]);
      expect(violations).toEqual([]);
    });

    it("reads a call after a closed block comment or a quoted URL as code, not as prose", () => {
      const { declarations, violations } = findPolicyDeclarations({
        relativeFile: probeFile,
        content: [
          "export const afterBlockCommentPolicy = /* fallback */ definePolicy({});",
          'export const afterUrlPolicy = withDocs("https://example.test/policies", definePolicy({}));',
        ].join("\n"),
      });

      expect(declarations).toEqual([]);
      expect(violations).toEqual([
        expect.stringContaining(`${probeFile}:1: definePolicy call is neither the initializer of a constant`),
        expect.stringContaining(`${probeFile}:2: definePolicy call is neither the initializer of a constant`),
      ]);
    });

    it("fails closed on a call it cannot name", () => {
      const result = check([
        {
          relativePath: probeFile,
          source: "export const buildProbePolicy = (accountId: string) => definePolicy({ policyKey: accountId });\n",
        },
      ]);

      expect(result.declarations.map(({ symbol }) => symbol)).not.toContain("buildProbePolicy");
      expect(result.violations).toEqual([
        expect.stringContaining(`${probeFile}:1: definePolicy call is neither the initializer of a constant`),
      ]);
    });

    it("fails closed on a type-argument list that never closes", () => {
      const result = check([
        { relativePath: probeFile, source: "export const brokenProbePolicy = definePolicy<Readonly<{ a: 1 }>({});\n" },
      ]);

      expect(result.violations).toEqual([expect.stringContaining("type-argument list that never closes")]);
    });

    it.each([
      ["an alias", "const declare = definePolicy;\nexport const aliasedProbePolicy = declare({});\n"],
      ["a renamed import", 'import { definePolicy as declare } from "@chase-sets/platform-policy/define-policy";\n'],
      ["an optional call", "export const optionalProbePolicy = definePolicy?.({});\n"],
      ["a comment before the call", "export const commentedProbePolicy = definePolicy/* why */({});\n"],
      [
        "a quoted bracket that ends the type-argument list early",
        'export const quotedProbePolicy = definePolicy<{ op: ">" }>({});\n',
      ],
    ])("fails closed on %s, which it cannot read as a direct call", (_shape, source) => {
      const { declarations, violations } = findPolicyDeclarations({ relativeFile: probeFile, content: source });

      expect(declarations).toEqual([]);
      expect(violations).toEqual([
        expect.stringContaining(`${probeFile}:1: definePolicy is used here without being called directly`),
      ]);
    });

    it("passes a plain export specifier unread", () => {
      const { declarations, violations } = findPolicyDeclarations({
        relativeFile: "infrastructure/platform-policy/index.ts",
        content:
          'export {\n  createPolicyCache,\n  definePolicy,\n  type PolicyDefinition,\n} from "./define-policy";\n',
      });

      expect(declarations).toEqual([]);
      expect(violations).toEqual([]);
    });

    it("names two declarations in one file separately", () => {
      const { declarations } = findPolicyDeclarations({
        relativeFile: probeFile,
        content: `
export const firstProbePolicy: PolicyDefinition<ProbeValue> = definePolicy({ policyKey: "a" });

export const secondProbePolicy: PolicyDefinition<ProbeValue> = definePolicy({ policyKey: "b" });
`,
      });

      expect(declarations).toEqual([
        { file: probeFile, symbol: "firstProbePolicy", line: 2 },
        { file: probeFile, symbol: "secondProbePolicy", line: 4 },
      ]);
    });

    it("fails when two declarations share a name, because registration is matched by name", () => {
      const result = check(
        [
          { relativePath: probeFile, source: "export const sharedProbePolicy = definePolicy({});\n" },
          {
            relativePath: probeFile.replace("settlement", "pricing"),
            source: "export const sharedProbePolicy = definePolicy({});\n",
          },
        ],
        { crossContext: ["registeredCrossContextPolicy", "sharedProbePolicy"] },
      );

      expect(result.violations).toEqual(
        expect.arrayContaining([
          expect.stringContaining("sharedProbePolicy is declared more than once"),
          expect.stringContaining("policy declaration sharedProbePolicy is neither registered"),
        ]),
      );
      expect(result.violations).toHaveLength(2);
    });

    it("fails for a registered name that matches no declaration", () => {
      const result = check([], { crossContext: ["registeredCrossContextPolicy", "aliasedProbePolicy"] });

      expect(result.violations).toEqual([
        expect.stringContaining(
          `${settlementSourceFile}: registered policy name aliasedProbePolicy matches no definePolicy declaration`,
        ),
      ]);
    });

    it("fails when a registration list is no longer where the guard reads it", () => {
      const result = findPolicyConsoleRegistrationViolations(
        [
          { relativePath: policyConsoleCrossContextRegistrationFile, source: "const sources = [];\n" },
          { relativePath: policyConsoleOwnRegistrationFile, source: "const policies = [];\n" },
        ],
        { exceptions: [] },
      );

      expect(result.violations).toEqual([
        expect.stringContaining(
          `${policyConsoleOwnRegistrationFile}: expected exactly one \`ownPolicyDefinitions = [...]\``,
        ),
        expect.stringContaining(
          `${policyConsoleCrossContextRegistrationFile}: no composed owner policy console sources found`,
        ),
      ]);
    });

    it("fails closed on an unreadable tracked file", () => {
      const result = check([{ relativePath: probeFile, readError: "could not read tracked file (EACCES)" }]);

      expect(result.violations).toEqual([
        expect.stringContaining(`${probeFile}: could not read tracked file (EACCES)`),
      ]);
    });

    it("reads registered names across comments, not names mentioned inside them", () => {
      const sources = consoleSources({
        crossContext: ["registeredCrossContextPolicy /* omittedPolicy */ // anotherOmittedPolicy\n"],
      });
      const registration = findRegisteredPolicyNames(
        new Map(sources.map(({ relativePath, source }) => [relativePath, source])),
      );

      expect(registration.registrations).toEqual([
        {
          symbol: "registeredCrossContextPolicy",
          file: settlementSourceFile,
          imported: { symbol: "registeredCrossContextPolicy", module: "../../features/registered/domain/policy" },
        },
        {
          symbol: "registeredOwnPolicy",
          file: policyConsoleOwnRegistrationFile,
          imported: { symbol: "registeredOwnPolicy", module: "../../features/registered/domain/policy" },
        },
      ]);
      expect(registration.crossContextArrayCount).toBe(1);
      expect(registration.ownArrayCount).toBe(1);
    });

    it.each([
      ["factory call removed", settlementCall + ",", ""],
      ["factory call commented out", settlementCall + ",", "// " + settlementCall + ","],
      ["port not passed to the API", "...(policyConsoleCrossContext ? { policyConsoleCrossContext } : {})", ""],
      ["wrong pool", "options.pools.settlement", "options.pools.payments"],
      ["wrong late service", "runtime?.services.settlement", "runtime?.services.payments"],
    ])("does not register an owner export with %s", (_shape, original, modified) => {
      const sources = consoleSources().map((record) =>
        record.relativePath === policyConsoleCrossContextRegistrationFile
          ? { ...record, source: record.source.replace(original, modified) }
          : record,
      );
      const result = findPolicyConsoleRegistrationViolations(sources, { exceptions: [] });

      expect(result.registered.map(({ symbol }) => symbol)).toEqual(["registeredOwnPolicy"]);
      expect(result.violations).toEqual(
        expect.arrayContaining([
          expect.stringContaining("policy declaration registeredCrossContextPolicy is neither registered"),
          expect.stringContaining("no composed owner policy console sources found"),
        ]),
      );
    });

    it("fails for a declared policy omitted from a wired owner's definitions, even if mentioned in another array", () => {
      const result = check([
        { relativePath: probeFile, source: "export const mentionedOnlyPolicy = definePolicy({});" },
      ]);

      expect(result.registered.map(({ symbol }) => symbol)).toContain("registeredCrossContextPolicy");
      expect(result.violations).toEqual([
        expect.stringContaining("policy declaration mentionedOnlyPolicy is neither registered"),
      ]);
    });

    it("scans production TypeScript only", () => {
      expect(isPolicyDeclarationGuardedFile(probeFile)).toBe(true);
      expect(isPolicyDeclarationGuardedFile("infrastructure/platform-policy/examples/grace-period-policy.ts")).toBe(
        true,
      );
      expect(isPolicyDeclarationGuardedFile("infrastructure/platform-policy/resolver.test.ts")).toBe(false);
      expect(isPolicyDeclarationGuardedFile("bounded-contexts/settlement/tests/policy-fixture.ts")).toBe(false);
      expect(isPolicyDeclarationGuardedFile("infrastructure/platform-policy/test-support.ts")).toBe(false);
      expect(isPolicyDeclarationGuardedFile("infrastructure/platform-policy/define-policy.d.ts")).toBe(false);
      expect(isPolicyDeclarationGuardedFile("scripts/check-structure/business-literal-guard.mjs")).toBe(false);

      const result = check([
        {
          relativePath: "bounded-contexts/settlement/features/probe/domain/policy.test.ts",
          source: "export const testOnlyPolicy = definePolicy({});\n",
        },
      ]);
      expect(result.violations).toEqual([]);
    });
  });
});
