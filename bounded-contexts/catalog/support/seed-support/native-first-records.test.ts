import { fileURLToPath } from "node:url";
import type { AggregateDecider, AggregateEvolver, DomainEvent } from "@chase-sets/event-core";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  decideCatalogAlias,
  evolveCatalogAlias,
  initialCatalogAliasState,
} from "../../features/alias-equivalence/domain/domain";
import { seedBlueprints } from "../../features/blueprints/api/seed";
import { decideBlueprint, evolveBlueprint, initialBlueprintState } from "../../features/blueprints/domain/domain";
import { seedCategories } from "../../features/categories/api/seed";
import { decideCategory, evolveCategory, initialCategoryState } from "../../features/categories/domain/domain";
import { seedComponents } from "../../features/components/api/seed";
import { decideComponent, evolveComponent, initialComponentState } from "../../features/components/domain/domain";
import { seedDimensions } from "../../features/dimensions/api/seed";
import { decideDimension, evolveDimension, initialDimensionState } from "../../features/dimensions/domain/domain";
import { seedDisplayTemplates } from "../../features/display-templates/api/seed";
import {
  decideDisplayTemplate,
  evolveDisplayTemplate,
  initialDisplayTemplateState,
} from "../../features/display-templates/domain/domain";
import { seedFields } from "../../features/fields/api/seed";
import { decideField, evolveField, initialFieldState } from "../../features/fields/domain/domain";
import { seedProductContentConfiguration } from "../../features/product-contents/api/seed";
import { duplicateReferenceRecords, referenceRecords, seedReferenceData } from "../../features/reference-data/api/seed";
import {
  decideReferenceRecord,
  decideReferenceType,
  evolveReferenceRecord,
  evolveReferenceType,
  initialReferenceRecordState,
  initialReferenceTypeState,
} from "../../features/reference-data/domain/domain";
import type { CatalogServices } from "../authoring-support/services";
import { catalogIntegrationSeedRequirements } from "./catalog-integration-state";

vi.mock("@chase-sets/bounded-context-runtime", async (original) => ({
  ...(await original<object>()),
  retryLocalProjectionBlockedStream: async () => ({ state: "not-blocked" }),
}));

beforeAll(() => void vi.spyOn(console, "log").mockImplementation(() => undefined));
afterAll(() => void vi.restoreAllMocks());

/** A display template, which catalog-integration-state.ts does not list among what a bootstrap requires. */
function templateOf([made]: readonly DomainEvent[]) {
  if (made?.type !== "catalog.display-template.created") return undefined;
  const { displayTemplateId: id, key } = made.data as { displayTemplateId: string; key: string };
  return { aggregateName: "Display Template", id, key };
}

// The native bootstrap makes these itself, and reads here what an empty database gets.
it("gives the native bootstrap the first authoring records", async () => {
  const streams = new Map<string, DomainEvent[]>();
  const handler = <State, Command, Event extends DomainEvent>(
    decide: AggregateDecider<State, Command, Event>,
    evolve: AggregateEvolver<State, Event>,
    initial: State,
  ) => {
    const states = new Map<string, State>();
    return async ({ streamId, command }: { streamId: string; command: Command }) => {
      const state = states.get(streamId) ?? initial;
      const events = decide(state, command);
      states.set(streamId, events.reduce(evolve, state));
      streams.set(streamId, [...(streams.get(streamId) ?? []), ...events]);
    };
  };
  const services = {
    db: { query: async () => ({ rows: [], rowCount: 0 }) },
    dimensions: { commandHandler: handler(decideDimension, evolveDimension, initialDimensionState) },
    fields: { commandHandler: handler(decideField, evolveField, initialFieldState) },
    components: { commandHandler: handler(decideComponent, evolveComponent, initialComponentState) },
    blueprints: { commandHandler: handler(decideBlueprint, evolveBlueprint, initialBlueprintState) },
    categories: { commandHandler: handler(decideCategory, evolveCategory, initialCategoryState) },
    displayTemplates: {
      commandHandler: handler(decideDisplayTemplate, evolveDisplayTemplate, initialDisplayTemplateState),
    },
    referenceData: {
      projectors: [{ projectionName: "catalog-reference-data-projection" }],
      referenceTypeCommandHandler: handler(decideReferenceType, evolveReferenceType, initialReferenceTypeState),
      referenceRecordCommandHandler: handler(decideReferenceRecord, evolveReferenceRecord, initialReferenceRecordState),
    },
    catalogAliases: {
      catalogAliasCommandHandler: handler(decideCatalogAlias, evolveCatalogAlias, initialCatalogAliasState),
    },
  } as unknown as CatalogServices;

  const dimensions = await seedDimensions(services);
  const fields = await seedFields(services);
  await seedReferenceData(services);
  const components = await seedComponents(services, dimensions, fields);
  await seedBlueprints(services, components, dimensions, fields);
  await seedCategories(services);
  await seedDisplayTemplates(services);

  const required = new Map<string, (typeof catalogIntegrationSeedRequirements)[number]>(
    catalogIntegrationSeedRequirements.map((one) => [one.streamId, one]),
  );
  const superseded = new Map<string, object | undefined>(
    referenceRecords.map((one) => [one.referenceRecordId, one.supersededAttributes]),
  );
  const made = [...streams].map(([stream, events]) => {
    const one = required.get(stream) ?? templateOf(events);
    return {
      one: one?.aggregateName ?? "Alias",
      stream,
      id: one?.id,
      key: one?.key,
      typeKey: (one && "typeKey" in one && one.typeKey) || undefined,
      superseded: one && superseded.get(one.id),
      events: events.map((event) => [event.type, event.data]),
    };
  });
  expect(made.filter(({ one }) => one !== "Alias" && one !== "Display Template")).toHaveLength(required.size);
  const lines = [...made, ...duplicateReferenceRecords.map((duplicate) => ({ one: "Duplicate", ...duplicate }))];
  const written = lines.map((line) => JSON.stringify(line));
  await expect(`[\n${written.join(",\n")}\n]\n`).toMatchFileSnapshot(
    fileURLToPath(new URL("../authoring-support/catalog-api/src/first/records.json", import.meta.url)),
  );
});

it("gives the native bootstrap the first content types and inclusion policies", async () => {
  const types: unknown[] = [];
  const policies: unknown[] = [];
  const productContents = {
    upsertContentType: async (sent: unknown) => void types.push(sent),
    upsertInclusionPolicy: async (sent: unknown) => void policies.push(sent),
  };
  await seedProductContentConfiguration({ productContents } as unknown as CatalogServices);
  const written = { types, policies };
  await expect(`${JSON.stringify(written, null, 2)}\n`).toMatchFileSnapshot(
    fileURLToPath(new URL("../authoring-support/catalog-api/src/first/contents.json", import.meta.url)),
  );
});
