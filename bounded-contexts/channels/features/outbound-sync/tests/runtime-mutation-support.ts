import { readFileSync } from "node:fs";
import * as crypto from "node:crypto";
import { runInNewContext } from "node:vm";
import ts from "@chase-sets/typescript-compiler-api";
import * as postgres from "@chase-sets/event-core-postgres";
import * as admission from "../domain/admission";
import * as heldRaise from "../domain/held-raise";
import * as stagedHold from "../domain/staged-hold";
import * as stagedHolds from "../api/staged-holds";
import * as listingsInPlace from "../api/listings-in-place";
import * as resumeListings from "../api/resume-listings";
import * as endedConnections from "../api/ended-connections";
import * as policy from "../domain/policy";
import * as rejection from "../domain/rejection";
import * as contracts from "../domain/contracts";
import * as orderPullContract from "../domain/order-pull";
import * as validation from "../domain/validation";
import * as subjectOutcomeValidation from "../domain/subject-outcome-validation";
import * as orderPull from "../api/order-pull";
import * as liveExport from "../api/live-export";
import * as liveExportContract from "../domain/live-export-codec";
import * as canaryContract from "../domain/ready-to-ship-canary";
import * as canary from "../api/ready-to-ship-canary";
import * as store from "../api/store";
import * as runSettlement from "../../connector-feed/domain/run-settlement";
import * as trackingWriteBackCodec from "../domain/tracking-writeback-codec";
import * as trackingWriteBack from "../api/tracking-writeback";

export type SettlementMutant = "omission-guard" | "receipt-identity" | "transaction-split";

// Evaluate one exact source edit in memory, with the real imported dependencies.
// No product file or database fact is rewritten to manufacture a mutant result.
export function mutatedOutboundRuntime(
  mutant: SettlementMutant,
): typeof import("../api/runtime").createOutboundSyncRuntime {
  const source = readFileSync(new URL("../api/runtime.ts", import.meta.url), "utf8");
  const edits: Record<SettlementMutant, readonly [string, string]> = {
    "omission-guard": ['if (boundRun && boundRun.state !== "terminal" && !input.runSettlement)', "if (false)"],
    "receipt-identity": [
      "canonicalJson(receipt.run_settlement) !== canonicalJson(settlementReceiptRunIdentity(runSettlement))",
      "false",
    ],
    "transaction-split": [
      "await port!.settleBoundRun(db, {",
      'await db.query("COMMIT");\n          await port!.settleBoundRun(db, {',
    ],
  };
  const [before, after] = edits[mutant];
  if (source.split(before).length !== 2) throw new Error(`settlement-mutant-anchor-moved: ${mutant}`);
  const dependencies: Record<string, unknown> = {
    "node:crypto": crypto,
    "@chase-sets/event-core-postgres": postgres,
    "../domain/admission": admission,
    "../domain/held-raise": heldRaise,
    "../domain/staged-hold": stagedHold,
    "./staged-holds": stagedHolds,
    "./listings-in-place": listingsInPlace,
    "./resume-listings": resumeListings,
    "./ended-connections": endedConnections,
    "../domain/policy": policy,
    "../domain/rejection": rejection,
    "../domain/contracts": contracts,
    "../domain/order-pull": orderPullContract,
    "../domain/validation": validation,
    "../domain/subject-outcome-validation": subjectOutcomeValidation,
    "../domain/tracking-writeback-codec": trackingWriteBackCodec,
    "./order-pull": orderPull,
    "./live-export": liveExport,
    "./tracking-writeback": trackingWriteBack,
    "../domain/live-export-codec": liveExportContract,
    "../domain/ready-to-ship-canary": canaryContract,
    "./ready-to-ship-canary": canary,
    "./store": store,
    "../../connector-feed/domain/run-settlement": runSettlement,
  };
  assertNamedImportsBound(source, dependencies);
  const exports: Partial<typeof import("../api/runtime")> = {};
  runInNewContext(
    ts.transpileModule(source.replace(before, after), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText,
    {
      exports,
      require: (specifier: string) => {
        if (!Object.hasOwn(dependencies, specifier)) throw new Error(`settlement-mutant-import-unbound: ${specifier}`);
        return dependencies[specifier];
      },
    },
  );
  if (!exports.createOutboundSyncRuntime) throw new Error("settlement-mutant-export-missing");
  return exports.createOutboundSyncRuntime;
}

// A specifier bound to the wrong module transpiles fine and only fails when the
// mutant reaches that call, so prove every runtime named import exists up front.
function assertNamedImportsBound(source: string, dependencies: Record<string, unknown>): void {
  const file = ts.createSourceFile("runtime.ts", source, ts.ScriptTarget.ES2022);
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || statement.importClause?.isTypeOnly) continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    const specifier = (statement.moduleSpecifier as ts.StringLiteral).text;
    const bound = dependencies[specifier];
    for (const element of bindings.elements) {
      if (element.isTypeOnly) continue;
      const name = (element.propertyName ?? element.name).text;
      if (!bound || typeof bound !== "object" || !(name in bound))
        throw new Error(`settlement-mutant-import-missing: ${specifier}#${name}`);
    }
  }
}
