import { afterEach, describe, expect, it, vi } from "vitest";
import { queryProviderIntegrationOptions } from "../../source-observations/api/providers/provider-option-queries";
import {
  catalogProviderIntegrationProfileVersions,
  catalogProviderProfileVersionIngestionUnitKey,
} from "../../source-observations/api/providers/registry";
import { listProviderScopeDiscoveryTargets, type ProviderScopeDiscoveryTarget } from "./discovery-targets";
import { PROVIDER_REFRESH_CADENCE_CONFIG } from "./provider-refresh-cadence";
import decks from "./provider-scope-refresh-runner/tests/fixtures/championship-decks.json" with { type: "json" };
import fixture from "./provider-scope-refresh-runner/tests/fixtures/options.json" with { type: "json" };
import { classifyProviderScopeDiscoveryTarget } from "./scope-observation-matcher";

// The native refresh (./provider-scope-refresh-runner) asks for the same pages and makes the
// same options, cache keys and refusals of them. When a deliberate change here alters any,
// change the runner and the fixture with it.
type Answer = Readonly<{ status?: number; body?: string; code?: string }>;
type Answers = Readonly<Record<string, Answer>>;

const scheduled = new Set<string>(
  PROVIDER_REFRESH_CADENCE_CONFIG.filter((cadence) => cadence.scheduleEnabled && !cadence.manualOnly).map(
    (cadence) => cadence.providerKey,
  ),
);
const versions = catalogProviderIntegrationProfileVersions.filter((version) => scheduled.has(version.providerKey));
const targets = listProviderScopeDiscoveryTargets(versions, classifyProviderScopeDiscoveryTarget);

/** A target's options when the pages it asks for are answered so. Any other page is not found. */
async function query(target: ProviderScopeDiscoveryTarget, answers: Answers) {
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    asked.push(url);
    const { status = 200, body = "", code }: Answer = answers[url] ?? { status: 404 };
    if (code) throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(code), { code }) });
    return new Response(body, { status });
  });
  const { providerKey, profileKey, ingestionUnitKey, queryKind, languageCode } = target;
  const request = { providerKey, profileKey, ingestionUnitKey, queryKind, languageCode, parentValue: null };
  const page = await queryProviderIntegrationOptions({ ...request, forceRefresh: true }, null, null);
  return { asked, cacheKey: page.cache.cacheKey, options: page.items };
}

describe("the provider options fixture the native refresh shares", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("holds the active profiles of the scheduled providers", () => {
    const inOrder = (rows: readonly { unitKey: string; version: string }[]) =>
      [...rows].sort((a, b) => (`${a.unitKey} ${a.version}` < `${b.unitKey} ${b.version}` ? -1 : 1));
    const active = versions
      .filter((version) => version.active && version.lifecycle === "active")
      .map((version) => {
        const { providerKey, status, capabilities, languageOptions, optionQueries, connector } = version.profile;
        const { kind } = connector;
        return {
          providerKey: version.providerKey,
          profileKey: version.profileKey,
          version: version.profileVersion,
          unitKey: catalogProviderProfileVersionIngestionUnitKey(version),
          profile: {
            ...{ providerKey, status, capabilities, languageOptions, optionQueries },
            connector:
              connector.kind === "tcgdex-json"
                ? { kind, baseUrl: connector.baseUrl, endpoints: connector.endpoints }
                : { kind },
          },
        };
      });
    expect(inOrder(active)).toEqual(inOrder(fixture.profiles));
  });

  it("makes every target the options the fixture expects", async () => {
    const made = [];
    for (const target of targets) {
      const { providerKey, ingestionUnitKey: unitKey, queryKind, languageCode } = target;
      made.push({ providerKey, unitKey, queryKind, languageCode, ...(await query(target, fixture.answers)) });
    }
    expect(made).toEqual(fixture.options);
  });

  it("offers the World Championship decks of Scryfall one by one", async () => {
    const target = targets.find(({ providerKey }) => providerKey === "scryfall")!;
    const { asked, options } = await query(target, { "https://api.scryfall.com/sets": { body: decks.answer } });
    expect(asked).toEqual(["https://api.scryfall.com/sets"]);
    expect(options).toEqual(decks.options);
  });

  it.each(fixture.refused as readonly (Answer & { of: string; says: string })[])(
    "fails $of with: $says",
    async ({ of, says, ...answer }) => {
      const named = ({ providerKey, queryKind, languageCode }: ProviderScopeDiscoveryTarget) =>
        `${providerKey} ${queryKind} ${languageCode}` === of;
      const target = targets.find(named)!;
      const { asked } = await query(target, fixture.answers);
      const failure = await query(target, { [asked[0]!]: answer }).catch((error: unknown) => error);
      // The refresh keeps an error's message, whatever its class.
      expect(failure instanceof Error && failure.message).toBe(says);
    },
  );
});
