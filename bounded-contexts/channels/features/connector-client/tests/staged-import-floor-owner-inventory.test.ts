import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import ts from "@chase-sets/typescript-compiler-api";
import { evaluate } from "./coordinator-mutation-support";

const root = resolve(import.meta.dirname, "../../../../..");
function rawSend(source: string) {
  const file = ts.createSourceFile("inventory.ts", source, ts.ScriptTarget.Latest, true);
  let found = false;
  function visit(node: ts.Node) {
    if (
      ts.isCallExpression(node) &&
      (node.expression.getText(file) === "fetch" || node.expression.getText(file) === "globalThis.fetch")
    )
      found = true;
    ts.forEachChild(node, visit);
  }
  visit(file);
  return found;
}
describe("staged-import-floor-owner-inventory", () => {
  it("keeps product registration to live export, host-gated tracking write-back and the qualification-gated staged import, transport in the thin root, and no raw staged-import send", () => {
    const registry = readFileSync(resolve(root, "deployables/tcgplayer-connector-extension/src/executors.ts"), "utf8");
    expect(registry).toContain(
      "    createTcgplayerLiveExportExecutor(ports),\n    ...(orders\n      ? [\n          createTcgplayerTrackingWriteBackExecutor({\n            ...ports,\n            providerOrigin: orders.origin,\n            sellerOrigin: seller?.origin,\n            messageOrigin: messages?.origin,\n            messageAccess: ports.messageAccess,\n          }),\n          createTcgplayerShipWithoutTrackingExecutor({\n            ...ports,\n            providerOrigin: orders.origin,\n            sellerOrigin: seller?.origin,\n            messageOrigin: messages?.origin,\n            messageAccess: ports.messageAccess,\n          }),\n        ]\n      : []),\n    ...stagedImportExecutors(ports.clock),\n  ];",
    );
    // The staged import is built once, from the two recorded qualifications alone: the registry supplies no
    // record, no origin and no request port, and registers nothing when either record does not decode.
    expect(registry).toContain(
      "  try {\n    return [\n      createTcgplayerStagedImportExecutor({\n        clock,\n        settle: tcgplayerStagedImportRunSettlement,\n        moveToLive: createRecordedTcgplayerMoveToLiveStage(),\n      }),\n    ];\n  } catch {\n    return [];\n  }",
    );
    expect(registry.match(/createTcgplayerStagedImportExecutor\(/g)).toHaveLength(1);
    expect(registry).not.toContain("qualification:");
    const coordinator = readFileSync(resolve(import.meta.dirname, "../domain/operation-coordinator.ts"), "utf8");
    const guard = readFileSync(resolve(import.meta.dirname, "../domain/staged-import-dispatch.ts"), "utf8");
    for (const source of [registry, coordinator, guard]) expect(rawSend(source)).toBe(false);
    expect(rawSend(`${guard}\nfetch('https://synthetic.invalid/raw-bypass');`)).toBe(true);
    expect(coordinator).toContain('executor.providerRequests === "tcgplayer-staged-import"');
    expect(guard).toContain("ports.provider(admitted, prepare, (send) =>");
    expect(guard).toContain("send(new Request(request, { signal: combined }))");
    expect(guard).not.toContain("ports.request(new Request(request");
    const compose = readFileSync(resolve(root, "deployables/tcgplayer-connector-extension/src/compose.ts"), "utf8");
    expect(compose).toContain("coordinate: coordinator.coordinate");
    expect(compose).toContain("register({ retentionStore, clock, messageAccess: messaging.access })");
    expect(compose).not.toMatch(/register\([^)]*request/);
    expect(compose).toContain("createConnectorOperationCoordinator({");
    expect(compose).toContain("scheduler,");
  });
  it("registers no staged import, and so advertises no listing work, when the recorded qualification does not decode", () => {
    const registry = readFileSync(resolve(root, "deployables/tcgplayer-connector-extension/src/executors.ts"), "utf8");
    const named = (key: string, accepts: readonly string[]) => () => ({ key, accepts });
    const keys = (stagedImport: (ports: unknown) => unknown, moveStage: () => unknown = () => "recorded-stage") =>
      (
        evaluate(registry, {
          "@chase-sets/channels/client": {
            createTcgplayerLiveExportExecutor: named("live-export", ["tcgplayer-live-export"]),
            createTcgplayerShipWithoutTrackingExecutor: named("ship-without-tracking", []),
            createTcgplayerTrackingWriteBackExecutor: named("tracking-write-back", []),
            createTcgplayerStagedImportExecutor: stagedImport,
            createRecordedTcgplayerMoveToLiveStage: moveStage,
            tcgplayerStagedImportRunSettlement: {},
          },
          "./host-registry": { connectorHostRegistry: [] },
        }).connectorExecutors as (ports: unknown) => readonly Readonly<{ key: string; accepts: readonly string[] }>[]
      )({ clock: {} });
    const listing = named("staged-import", ["publish", "update", "delist"]);
    expect(keys(listing).map((executor) => executor.key)).toEqual(["live-export", "staged-import"]);
    // The executor's construction throws exactly this when the record carries no Staged read authority.
    const undecoded = keys(() => {
      throw new Error("staged-import-qualification-read-authority-unobserved");
    });
    expect(undecoded.map((executor) => executor.key)).toEqual(["live-export"]);
    expect(undecoded.flatMap((executor) => executor.accepts)).toEqual(["tcgplayer-live-export"]);
    // Without a usable Move to Live record no listing work is taken either: uploads would only pile up in Staged.
    const stagedOnly = keys(listing, () => {
      throw new Error("move-to-live-qualification-staged-qualification-mismatch");
    });
    expect(stagedOnly.map((executor) => executor.key)).toEqual(["live-export"]);
    // The executor is always given the recorded stage.
    let given: unknown;
    keys((ports) => {
      given = ports;
      return listing();
    });
    expect(given).toMatchObject({ moveToLive: "recorded-stage" });
  });
  it("enrolls the exact DB producer test and excludes it from local non-DB unit tests", () => {
    const pkg = JSON.parse(readFileSync(resolve(root, "bounded-contexts/channels/package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    const dbArgs = Object.entries(pkg.scripts)
      .filter(([name]) => /^test:db:\d+$/.test(name))
      .flatMap(([, script]) => script.split(/\s+/));
    const path = "features/connector-feed/tests/staged-import-floor-policy-production.db.test.ts";
    expect(dbArgs.filter((argument) => argument === path)).toHaveLength(1);
    expect(pkg.scripts["test:unit"]).toContain(`--exclude ${path}`);
  });
});
