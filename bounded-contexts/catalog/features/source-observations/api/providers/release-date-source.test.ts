import { describe, expect, it } from "vitest";
import { catalogProviderIntegrationProfileVersions } from "./registry";
import type { CatalogProviderIntegrationProfileVersionRecord } from "./profile-types";
import { releaseDateSource } from "./release-date-source";

describe("release date source", () => {
  it("says what the date means for every registered mapping that gives one", () => {
    const dated = (
      catalogProviderIntegrationProfileVersions as readonly CatalogProviderIntegrationProfileVersionRecord[]
    ).flatMap(({ providerKey, executableMappingContract: contract }) => {
      const normalized = contract?.normalizedObservation;
      return normalized && "releaseDate" in normalized.fields ? [{ providerKey, kind: normalized.outputKind }] : [];
    });

    expect(dated.length).toBeGreaterThan(0);
    expect(dated.filter(({ providerKey, kind }) => releaseDateSource(providerKey, kind) === undefined)).toEqual([]);
  });

  it("does not guess for a provider that is not listed", () => {
    expect(releaseDateSource("unlisted", "magic-card-print")).toBeUndefined();
    expect(releaseDateSource("tcgplayer", "provider-product")).toBeUndefined();
  });
});
