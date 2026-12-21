import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import { defineConfig, type UserConfig } from "vite";
import { createWorkspaceSourceAliases } from "../../scripts/workspace-source-aliases.mjs";
import { buildConnectorManifest } from "@chase-sets/channels";
import { linkIntentOrigins } from "@chase-sets/platform-runtime/link-intents";
import { connectorHostRegistry } from "./src/host-registry";
const operatorPublicKey =
  "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAvBMv5xfZFqsgLsDHVgJsQE4oH5c+GbIgS1sB9zcwCT06+rCErQCyAFCdYW/CWbvQrzbNfZ2pSxNVlbF4+jSvNNcA+jC7xfsv20xDdWqcmT+4FFcDhDchzYNemi/E++Ru5OTFmYBDWjeYFtMHslO5s5he3/eXgVO9oWbePLhFkL0kiplFQfZNgC3qe9R1BKFjIMUIn0AM9HPMTpHsdOVA9rRfede3CdIEEi2fH0cTUHtQ9F8uFkvupCznOn9t4TdR0VMikx/dbNDtaHD+vAgotG/chEAcQlx1joKG9VwsZ4XtjpQbHQYLnWJCsis31bqOUpAaxh92NJIaEi2BLbEeaQIDAQAB";
import {
  assertHarnessOrigins,
  connectorHostRegistry as harnessHosts,
  platformOrigin as harnessPlatform,
} from "./__tests__/harness/origins";

const clientIdPattern = /^cc_client_[0-9a-f-]{36}$/;
const localOriginPattern = /^http:\/\/(?:localhost|127\.0\.0\.1):\d+$/;
export const connectorTargets = {
  staging: linkIntentOrigins["marketplace-web"].staging,
  production: linkIntentOrigins["marketplace-web"].production,
} as const;

export type ConnectorBuildMode =
  | "connector-local"
  | "connector-staging"
  | "connector-production"
  | "platform-local"
  | "platform-staging"
  | "platform-production"
  | "harness";

function configuredClientId() {
  return process.env.VITE_CONNECTOR_CLIENT_ID ?? "";
}

function localPlatformOrigin() {
  const configured = process.env.VITE_PLATFORM_API_URL;
  if (configured === undefined || configured === "") return "http://localhost:6182";
  if (
    !localOriginPattern.test(configured) ||
    new URL(configured).pathname !== "/" ||
    new URL(configured).search ||
    new URL(configured).hash
  )
    throw new Error("connector-local-origin-refused");
  return configured;
}

function deployedPlatformOrigin(target: "staging" | "production") {
  const expected = connectorTargets[target];
  for (const value of [process.env.VITE_PLATFORM_API_URL, process.env.PLATFORM_API_URL])
    if (value !== undefined && value !== "" && value !== expected) throw new Error("connector-deployed-origin-refused");
  const clientId = configuredClientId();
  if (!clientIdPattern.test(clientId)) throw new Error("connector-client-id-refused");
  return expected;
}

export function connectorManifestInput(mode: ConnectorBuildMode = "connector-local") {
  const harness = mode === "harness";
  const target =
    mode === "connector-staging" || mode === "platform-staging"
      ? "staging"
      : mode === "connector-production" || mode === "platform-production"
        ? "production"
        : null;
  if (
    !harness &&
    ![
      "connector-local",
      "connector-staging",
      "connector-production",
      "platform-local",
      "platform-staging",
      "platform-production",
    ].includes(mode)
  )
    throw new Error("connector-build-mode-refused");
  return harness
    ? {
        platformOrigin: harnessPlatform,
        hostRegistry: harnessHosts,
        permissionRegistry: ["identity", "storage", "alarms"],
      }
    : {
        platformOrigin: target ? deployedPlatformOrigin(target) : localPlatformOrigin(),
        hostRegistry: connectorHostRegistry,
        permissionRegistry: ["identity", "storage", "alarms"],
      };
}

const platformAdminMatches = ["https://admin.staging.chasesets.com/*", "https://admin.chasesets.com/*"] as const;

/**
 * The manifest a build writes. Every build admits external messages from its one platform origin
 * (the marketplace, where the seller's connection page asks the extension to finish pairing); the
 * platform builds also admit the two admin origins, for the Catalog operator handoff.
 */
export function connectorBuildManifest(mode: ConnectorBuildMode = "connector-local") {
  const baseManifest = buildConnectorManifest(connectorManifestInput(mode));
  if (!mode.startsWith("platform-")) return baseManifest;
  return {
    ...baseManifest,
    name: "Chase Sets TCGplayer Platform Extension",
    key: operatorPublicKey,
    externally_connectable: {
      matches: [...new Set([...baseManifest.externally_connectable.matches, ...platformAdminMatches])],
    },
    host_permissions: [
      ...baseManifest.host_permissions,
      "https://admin.staging.chasesets.com/*",
      "https://admin.chasesets.com/*",
      "https://mpapi.tcgplayer.com/*",
      "https://mp-search-api.tcgplayer.com/*",
    ].sort(),
    action: { default_title: "platform", default_popup: "popup.html" },
    incognito: "not_allowed",
    sandbox: { pages: ["sandbox.html"] },
    content_security_policy: {
      extension_pages: "script-src 'self'; object-src 'none'",
      sandbox: "sandbox allow-scripts; script-src 'self'; object-src 'none'",
    },
  };
}

export function connectorViteConfig(mode: ConnectorBuildMode = "connector-local"): UserConfig {
  const harness = mode === "harness";
  const platform = mode.startsWith("platform-");
  if (
    !harness &&
    ![
      "connector-local",
      "connector-staging",
      "connector-production",
      "platform-local",
      "platform-staging",
      "platform-production",
    ].includes(mode)
  )
    throw new Error("connector-build-mode-refused");
  const input = connectorManifestInput(mode);
  if (harness) {
    assertHarnessOrigins(process.env.VITE_PLATFORM_API_URL ?? harnessPlatform, input.hostRegistry);
    if (
      Object.keys(process.env).some((key) =>
        /^TCGPLAYER_|PROVIDER.*(?:SESSION|CREDENTIAL)|CONNECTOR.*CONFIG_ROOT/i.test(key),
      )
    )
      throw new Error("connector-harness-environment-refused");
  }
  return {
    resolve: {
      alias: [
        ...createWorkspaceSourceAliases(),
        ...(harness
          ? [
              {
                find: "./executors",
                replacement: resolve(import.meta.dirname, "__tests__/harness/executors.harness.ts"),
              },
              { find: "./host-registry", replacement: resolve(import.meta.dirname, "__tests__/harness/origins.ts") },
            ]
          : []),
      ],
    },
    define: {
      "import.meta.env.VITE_PLATFORM_API_URL": JSON.stringify(input.platformOrigin),
      "import.meta.env.VITE_CONNECTOR_CLIENT_ID": JSON.stringify(configuredClientId()),
      ...(harness
        ? {
            "import.meta.env.VITE_HARNESS_EXECUTOR_UNIT": JSON.stringify(
              process.env.CONNECTOR_HARNESS_EXECUTOR_UNIT ?? "operation",
            ),
          }
        : {}),
    },
    build: {
      outDir: harness ? "dist-harness" : platform ? `dist-${mode}` : "dist",
      emptyOutDir: true,
      rolldownOptions: {
        preserveEntrySignatures: "strict",
        input: {
          background: resolve(
            import.meta.dirname,
            harness
              ? "__tests__/harness/entry.harness.ts"
              : platform
                ? "src/platform-background.ts"
                : "src/background.ts",
          ),
          ...(platform ? { popup: resolve(import.meta.dirname, "src/platform-popup.ts") } : {}),
          ...(platform ? { sandbox: resolve(import.meta.dirname, "src/platform-sandbox.ts") } : {}),
        },
        output: {
          entryFileNames: "[name].js",
          ...(platform || harness ? { assetFileNames: "[name][extname]" } : { codeSplitting: false }),
        },
      },
    },
    plugins: [
      {
        name: "connector-closed-entry-graph",
        generateBundle(_options, bundle) {
          const worker = bundle["background.js"];
          if (
            (!platform && !harness && Object.keys(bundle).join() !== "background.js") ||
            !worker ||
            worker.type !== "chunk" ||
            worker.imports.length ||
            worker.dynamicImports.length ||
            /\bnode:|\bimportScripts\s*\(|\bsetPopup\s*\(|\beval\s*\(|\bnew Function\s*\(/.test(worker.code)
          )
            throw new Error("connector-entry-graph-refused");
          if (
            !harness &&
            (Object.keys(worker.modules).some((id) => /[\\/]__tests__[\\/]|[\\/]e2e[\\/]|[\\/]tests[\\/]/.test(id)) ||
              /127\.0\.0\.1:4617[45]|SYNTHETIC_7940/.test(worker.code))
          )
            throw new Error("connector-product-harness-leak");
          if (platform) {
            const source = readFileSync(resolve(import.meta.dirname, "src/popup.html"), "utf8");
            this.emitFile({ type: "asset", fileName: "popup.html", source });
            const sandbox = readFileSync(resolve(import.meta.dirname, "src/platform-sandbox.html"), "utf8");
            this.emitFile({ type: "asset", fileName: "sandbox.html", source: sandbox });
          }
          const manifest = connectorBuildManifest(mode);
          if (!harness) {
            // The access page asks once for every optional TCGplayer origin: orders, card details and market prices.
            const origins = [
              ...new Set(connectorHostRegistry.filter((host) => host.optional).map((host) => host.origin + "/*")),
            ];
            if (origins.length !== 5) throw new Error("connector-order-origins-refused");
            const source = (name: string) => readFileSync(resolve(import.meta.dirname, "src", name), "utf8");
            this.emitFile({
              type: "asset",
              fileName: "order-access.html",
              source: source("order-access.html").replace("{{platformOrigin}}", input.platformOrigin),
            });
            this.emitFile({
              type: "asset",
              fileName: "order-access.js",
              source: `const orderOrigins=${JSON.stringify(origins)};\n` + source("order-access.js"),
            });
          }
          this.emitFile({ type: "asset", fileName: "manifest.json", source: `${JSON.stringify(manifest, null, 2)}\n` });
        },
      },
    ],
  };
}
export default defineConfig(({ mode }) => connectorViteConfig(mode as ConnectorBuildMode));
