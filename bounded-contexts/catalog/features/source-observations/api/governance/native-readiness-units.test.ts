import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import {
  catalogProviderIntegrationProfileVersions,
  type CatalogProviderIntegrationProfileVersionRecord,
} from "../provider-integration-profiles";
import { createLorcanajsonProviderAdapter } from "../provider-adapters/lorcanajson";
import { createLorcastProviderAdapter } from "../provider-adapters/lorcast";
import { createMtgjsonProviderAdapter } from "../provider-adapters/mtgjson";
import { createReferenceCardsProviderAdapter } from "../provider-adapters/reference-cards";
import { ProviderAdapterRegistry } from "../provider-adapters/registry";
import { createScrydexOnePieceProviderAdapter } from "../provider-adapters/scrydex-one-piece";
import { createScryfallProviderAdapter } from "../provider-adapters/scryfall";
import { createTcgdexProviderAdapter } from "../provider-adapters/tcgdex";
import { createTcgplayerProviderAdapter } from "../provider-adapters/tcgplayer";
import { createYgojsonProviderAdapter } from "../provider-adapters/ygojson";
import { createYgoprodeckProviderAdapter } from "../provider-adapters/ygoprodeck";
import { createCatalogIntegrationDryRunProofRegistry } from "./catalog-integration-dry-run-proofs";
import { readCatalogIntegrationReadiness } from "./catalog-integration-readiness-evidence";
import { createCatalogIntegrationRolloutControlPolicy } from "./catalog-integration-rollout-controls";

const file = fileURLToPath(
  new URL("../../../../support/authoring-support/catalog-providers-api/src/readiness/units.ndjson", import.meta.url),
);

// Where a sample product of TCGplayer says it came from. Nothing asks there, so the crate gets the address without the
// host.
const host = /https:\/\/(?:[a-z0-9-]+\.)*tcgplayer\.com(?![\w-])/gi;

/** What the native host puts in from the version in force. */
const versionInForce = {
  profileVersion: "{profileVersion}",
  profile: { connector: { kind: "{connectorKind}" } },
} as unknown as CatalogProviderIntegrationProfileVersionRecord;

/**
 * Every provider in the order of the runtime. Only Scrydex would send anything, and `status` answers it. Without one
 * there is no key to ask it with.
 */
function readUnits(status: number | null) {
  const answer = {
    data: {
      period_start: "2027-01-01T00:00:00.000Z",
      period_end: "2027-02-01T00:00:00.000Z",
      credits_remaining: 900,
      total_credits_consumed: 100,
      overage_credits_consumed: 0,
    },
  };
  const registry = new ProviderAdapterRegistry([
    createReferenceCardsProviderAdapter(),
    createTcgdexProviderAdapter({ loadActiveProfileVersion: async () => versionInForce }),
    createTcgplayerProviderAdapter({
      loadProfileVersions: async () =>
        catalogProviderIntegrationProfileVersions.filter((version) => version.providerKey === "tcgplayer"),
    }),
    createMtgjsonProviderAdapter(),
    createLorcanajsonProviderAdapter(),
    createLorcastProviderAdapter(),
    createScryfallProviderAdapter(),
    createYgoprodeckProviderAdapter(),
    createYgojsonProviderAdapter(),
    createScrydexOnePieceProviderAdapter({
      credentials: { apiKey: status === null ? "" : "stand-in", teamId: "stand-in" },
      fetch: async () => {
        if (status === null) throw new Error("Scrydex is asked without a key.");
        return Response.json(answer, { status });
      },
      now: () => new Date("2027-01-05T10:00:00.000Z"),
    }),
  ]);
  return readCatalogIntegrationReadiness(
    registry,
    createCatalogIntegrationDryRunProofRegistry(),
    createCatalogIntegrationRolloutControlPolicy(),
    ({ descriptor, transportDiagnostics, credentialReadiness, dryRun }) => ({
      descriptor,
      transportDiagnostics,
      credentialReadiness,
      dryRun,
    }),
  );
}

// The native host reads no fixtures and has no adapters. What they tell without asking anybody is in its crate: a line
// for each unit, with Scrydex as it is after a usage check, and then what it tells of a key it could not use and of none.
it("gives the native API what the adapters tell of their units", async () => {
  const { units } = await readUnits(200);
  const scrydex = async (status: number | null) =>
    (await readUnits(status)).units.find((unit) => unit.descriptor.providerKey === "scrydex")!;
  const refused = await Promise.all(
    [401, 403, null].map(async (status) => {
      const { state, importBlocking, diagnosticCode, message } = (await scrydex(status)).credentialReadiness[0]!;
      return { state, importBlocking, diagnosticCode, message };
    }),
  );
  const [withoutAKey] = (await scrydex(null)).transportDiagnostics;
  const lines = [...units, { refused, withoutAKey }].map((line) =>
    JSON.stringify(line).replace(host, "https://provider.example"),
  );
  await expect(`${lines.join("\n")}\n`).toMatchFileSnapshot(path.normalize(file));
});
