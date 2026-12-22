import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "@chase-sets/typescript-compiler-api";
import { describe, expect, it } from "vitest";
import { repoRoot } from "../lib/repo.mjs";

// The API and worker hosts hand each context only the ports its context.json declares and drop the
// rest without an error. Most ports are optional, so a context that reads an undeclared one runs as if
// the host never supplied it. This compares the port type each context module is built with against
// its declarations.

// Ports a context reads that no host supplies: test seams, defaults, and capabilities not bound yet.
// Supplying one of these from a host also requires declaring it, so remove it here at the same time.
const unsuppliedPorts = {
  authenticity: ["facilityDirectory"],
  catalog: ["bulkJobReader"],
  channels: [
    "channelCredentialCapabilities",
    "clock",
    "credentialAuthority",
    "ebaySellerSetupReconciliationAdmission",
    "policyAuthority",
    "readChannelHealthHold",
    "resolveTcgplayerOrderPullAuthority",
    "setupResolver",
  ],
  discovery: ["searchEmbeddingProvider"],
  fulfillment: ["returnFacilityDirectory", "returnIntakeEvidenceSecurityScanner"],
  // The API runtime adds this one itself for the context that declares capabilityAdministrationAuthority.
  identity: ["accountCapabilityRegistry"],
  inventory: ["importProductRollout"],
  ordering: ["shippingQuotePolicy"],
  payments: ["evidenceWindowDisposition"],
  settlement: ["negativeBalancePolicy", "payoutDestinationFrictionPolicy", "sensitiveActionVerifier"],
};

const contextsRoot = path.join(repoRoot, "bounded-contexts");
const contextNames = readdirSync(contextsRoot, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && ts.sys.fileExists(path.join(contextsRoot, entry.name, "context.json")))
  .map((entry) => entry.name);

function indexFile(contextName) {
  return path.join(contextsRoot, contextName, "index.ts");
}

function createContextsProgram() {
  const configPath = path.join(repoRoot, "tsconfig.base.json");
  const { options } = ts.parseJsonConfigFileContent(
    ts.readConfigFile(configPath, ts.sys.readFile).config,
    { ...ts.sys, readDirectory: () => [] },
    repoRoot,
  );
  return ts.createProgram(contextNames.map(indexFile), { ...options, noEmit: true, skipLibCheck: true });
}

/** The property names of the host-port type argument each context passes to defineBoundedContextModule. */
function readPortNames(program, contextName) {
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(indexFile(contextName));
  const names = new Set();
  let modules = 0;
  const visit = (node) => {
    if (ts.isCallExpression(node) && node.expression.getText(source) === "defineBoundedContextModule") {
      modules += 1;
      const portsNode = node.typeArguments?.[2];
      if (!portsNode) throw new Error(`${contextName} must name its host-port type.`);
      const type = checker.getNonNullableType(checker.getTypeFromTypeNode(portsNode));
      // An unresolved type reads as `any` with no properties, which would pass for every context.
      if (type.flags & ts.TypeFlags.Any) throw new Error(`${contextName} host-port type did not resolve.`);
      for (const property of checker.getPropertiesOfType(type)) names.add(property.name);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (modules !== 1) throw new Error(`${contextName} must define exactly one context module.`);
  return names;
}

function hostSources() {
  return ["platform-api", "platform-worker"].flatMap((deployable) => {
    const root = path.join(repoRoot, "deployables", deployable, "src");
    return readdirSync(root, { recursive: true })
      .map((entry) => path.join(root, String(entry)))
      .filter((file) => file.endsWith(".ts"))
      .map((file) => readFileSync(file, "utf8"));
  });
}

describe("declared host ports", () => {
  it("declares every host port a context reads, except the ones no host supplies", () => {
    const program = createContextsProgram();
    const undeclared = {};
    for (const contextName of contextNames) {
      const manifest = JSON.parse(readFileSync(path.join(contextsRoot, contextName, "context.json"), "utf8"));
      const declared = new Set((manifest.hostPorts ?? []).map((port) => port.portName));
      const missing = [...readPortNames(program, contextName)].filter((name) => !declared.has(name)).sort();
      if (missing.length > 0) undeclared[contextName] = missing;
    }
    expect(undeclared).toEqual(unsuppliedPorts);
  });

  it("keeps the unsupplied ports out of both hosts", () => {
    const sources = hostSources();
    const supplied = Object.values(unsuppliedPorts)
      .flat()
      // Both hosts use "clock" for unrelated values, so a search for the word says nothing about the port.
      .filter((name) => name !== "clock")
      .filter((name) => sources.some((source) => new RegExp(`\\b${name}\\b`).test(source)));
    expect(supplied).toEqual([]);
  });
});
