import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import type { AggregateDecider, AggregateEvolver, DomainEvent } from "@chase-sets/event-core";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { errorHandler } from "@chase-sets/platform-runtime/error-handler";
import { createId } from "@chase-sets/primitives/typed-ids";
import { blueprintRoutes } from "../features/blueprints/api/route";
import { decideBlueprint, evolveBlueprint, initialBlueprintState } from "../features/blueprints/domain/domain";
import { catalogItemRoutes } from "../features/catalog-items/api/route";
import { decideCatalogItem, evolveCatalogItem, initialCatalogItemState } from "../features/catalog-items/domain/domain";
import { categoryRoutes } from "../features/categories/api/route";
import { createCategoryRuntime } from "../features/categories/api/runtime";
import { componentRoutes } from "../features/components/api/route";
import { decideComponent, evolveComponent, initialComponentState } from "../features/components/domain/domain";
import type { CatalogAuthoringEnv } from "../support/authoring-support/api";

const context = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: "usr_test" as never, forAccountId: "acc_test" as never },
};
const english = (en: string) => ({ defaultLocale: "en", values: { en } });

/** The operator routes over one in-memory event store, so a test sees what was stored. */
function harness() {
  const memory = createInMemoryEventStore();
  const { eventStore } = memory;
  function served<State, Command, Event extends DomainEvent>(
    initial: State,
    evolve: AggregateEvolver<State, Event>,
    decide: AggregateDecider<State, Command, Event>,
  ) {
    const codec = createPassthroughDomainEventCodec<Event>();
    const { commandHandler } = createAggregateCommandHandler({
      eventStore,
      codec,
      initialState: () => initial,
      evolve,
      decide,
    });
    return { commandHandler } as never;
  }

  const jobs = {} as never;
  const app = new Hono<CatalogAuthoringEnv>();
  app.use("*", async (c, next) => {
    c.set("context", context);
    await next();
  });
  app.onError(errorHandler);
  app.route("/items", catalogItemRoutes(served(initialCatalogItemState, evolveCatalogItem, decideCatalogItem), jobs));
  app.route("/components", componentRoutes(served(initialComponentState, evolveComponent, decideComponent), jobs));
  app.route("/blueprints", blueprintRoutes(served(initialBlueprintState, evolveBlueprint, decideBlueprint), jobs));
  app.route("/categories", categoryRoutes(createCategoryRuntime({ eventStore, db: {} } as never), jobs));

  const stored = () => memory.readAllEvents();
  async function send(method: "POST" | "PUT" | "DELETE", path: string, body: unknown = {}) {
    const headers = { "content-type": "application/json" };
    const response = await app.request(path, { method, headers, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  }
  /** Sends what has to be refused, and sees that nothing was stored. */
  async function refused(method: "POST" | "PUT", path: string, body: unknown, message: string) {
    const before = stored().length;
    const answer = await send(method, path, body);
    expect(answer).toMatchObject({ status: 400, body: { error: { message } } });
    expect(stored()).toHaveLength(before);
  }
  /** Sends what has to be stored, and answers what the last event holds. */
  async function accepted(method: "POST" | "PUT" | "DELETE", path: string, body?: unknown) {
    const before = stored().length;
    const answer = await send(method, path, body);
    expect([200, 201], JSON.stringify(answer.body)).toContain(answer.status);
    expect(stored()).toHaveLength(before + 1);
    return stored().at(-1)?.payload as Record<string, unknown>;
  }
  return { eventStore, stored, send, refused, accepted };
}

async function withItem() {
  const api = harness();
  const itemId = createId("cat");
  await api.accepted("POST", "/items", { itemId, title: "Pikachu" });
  return { ...api, itemId, item: `/items/${itemId}` };
}

describe("the external references of a Catalog Item", () => {
  it.each(["product", "catalog-item"])(
    "refuses a %s reference that reads like another one of the item",
    async (kind) => {
      const { item, send, accepted, refused } = await withItem();
      const at = (key: string) => `${item}/external-${kind}-references/${key}`;
      await accepted("PUT", at("a/b%3Ac"));
      await refused(
        "PUT",
        at("a%3Ab/c"),
        {},
        'This item already has a reference with provider "a" and key "b:c". Together they read "a:b:c", like this one. Unlink that one first.',
      );

      // The item is still there to be changed, and the same key of another provider is another reference.
      await accepted("PUT", at("d/b%3Ac"));
      expect((await send("PUT", at("a/b%3Ac"))).status).toBe(200);
      await accepted("DELETE", at("a/b%3Ac"));
      await accepted("PUT", at("a%3Ab/c"));
    },
  );

  it.each([
    ["product", { selectedOptions: [] }],
    ["catalog-item", {}],
  ])("reads an item that already holds two %s references which read alike", async (kind, more) => {
    const { item, itemId, eventStore, stored, accepted } = await withItem();
    const append = (providerKey: string, externalKey: string) =>
      eventStore.appendToStream({
        streamId: `catalog.item-${itemId}`,
        expectedVersion: "any",
        context,
        events: [
          {
            eventType: `catalog.catalog-item.external-${kind}-reference-linked`,
            payload: { providerKey, externalKey, ...more },
          },
        ],
      } as never);
    await append("a", "b:c");
    await append("a:b", "c");
    expect(stored()).toHaveLength(3);
    await accepted("PUT", `${item}/tags`, { tags: ["foil"] });
    await accepted("DELETE", `${item}/external-${kind}-references/a%3Ab/c`);
  });
});

describe("the lists and texts of a Catalog Item", () => {
  it.each([["https://pictures.example/1.png"], [undefined], [null], [{ 0: "a" }], [["a", 7]], [["a", null]]])(
    "refuses %j where a list of texts belongs",
    async (list) => {
      const { item, refused } = await withItem();
      await refused("PUT", `${item}/image-urls`, { imageUrls: list }, "imageUrls must be a list of texts.");
      await refused("PUT", `${item}/tags`, { tags: list }, "tags must be a list of texts.");
    },
  );

  it("stores the lists it stored before", async () => {
    const { item, accepted } = await withItem();
    const imageUrls = ["https://pictures.example/2.png", " x ", "", " x "];
    expect(await accepted("PUT", `${item}/image-urls`, { imageUrls })).toEqual({ imageUrls });
    expect(await accepted("PUT", `${item}/image-urls`, { imageUrls: [] })).toEqual({ imageUrls: [] });
    expect(await accepted("PUT", `${item}/tags`, { tags: [" b ", "a", ""] })).toEqual({ tags: ["a", "b"] });
  });

  it.each([[{ values: { en: "Raichu" } }], [{ defaultLocale: "en" }], [{ en: "Raichu" }], [["Raichu"]], [7], [true]])(
    "refuses %j where a text belongs",
    async (text) => {
      const { item, refused } = await withItem();
      for (const name of ["title", "subtitle", "description"]) {
        const told = `${name} must be text, or a defaultLocale with values.`;
        const body = { title: "Raichu", [name]: text };
        await refused("PUT", `${item}/metadata`, body, told);
        await refused("POST", "/items", { itemId: createId("cat"), ...body }, told);
      }
    },
  );

  it.each([["Raichu"], [null], [["Raichu"]], [{ en: 7 }], [{ en: "Raichu", ja: null }]])(
    "refuses the values %j of a localized text",
    async (values) => {
      const { item, refused } = await withItem();
      for (const name of ["title", "subtitle", "description"])
        await refused(
          "PUT",
          `${item}/metadata`,
          { title: "Raichu", [name]: { defaultLocale: "en", values } },
          `${name}.values must hold a text for each locale.`,
        );
    },
  );

  it("stores the texts it stored before", async () => {
    const { item, accepted } = await withItem();
    const revise = (body: unknown) => accepted("PUT", `${item}/metadata`, body);
    const none = { defaultLocale: "en", values: {} };
    expect(await revise({ title: " Raichu ", subtitle: "Base", description: "Mouse" })).toEqual({
      languageCode: "en",
      title: english("Raichu"),
      subtitle: english("Base"),
      description: english("Mouse"),
    });
    expect(await revise({ title: { ...english("Raichu"), more: 1 }, subtitle: false })).toMatchObject({
      title: english("Raichu"),
      subtitle: null,
      description: english("Mouse"),
    });
    expect(await revise({ title: "Raichu", subtitle: "", description: null })).toMatchObject({
      subtitle: null,
      description: none,
    });
  });
});

describe("the rules of a Component", () => {
  async function withComponent() {
    const api = harness();
    const componentId = createId("cmp");
    await api.accepted("POST", "/components", { componentId, key: "card", name: "Card" });
    return { ...api, component: `/components/${componentId}` };
  }

  it.each([[undefined], [null], ["true"], [1]])("refuses %j for whether a rule is required", async (required) => {
    const { component, refused } = await withComponent();
    const told = "required must be true or false.";
    await refused("POST", `${component}/field-rules`, { fieldId: createId("fld"), required }, told);
    await refused("POST", `${component}/dimension-rules`, { dimensionId: createId("dim"), required }, told);
  });

  it.each([
    ["always", "appliesWhen must be a list of applicability clauses."],
    [{}, "appliesWhen must be a list of applicability clauses."],
    [[{ dimensionId: "fld_1", optionIds: [] }], "appliesWhen[0].dimensionId must start with dim_."],
    [[{ dimensionId: "dim_1" }], "appliesWhen[0].optionIds must start with chc_."],
    [[null], "appliesWhen[0].dimensionId must start with dim_."],
  ])("refuses %j for when a rule applies", async (appliesWhen, told) => {
    const { component, refused } = await withComponent();
    const rule = { dimensionId: createId("dim"), required: true, appliesWhen };
    await refused("POST", `${component}/dimension-rules`, rule, told);
  });

  it("stores the rules it stored before", async () => {
    const { component, accepted } = await withComponent();
    const [fieldId, first, second, third] = [createId("fld"), createId("dim"), createId("dim"), createId("dim")];
    const option = createId("chc");
    expect(await accepted("POST", `${component}/field-rules`, { fieldId, required: false })).toEqual({
      fieldId,
      required: false,
    });
    const add = (rule: unknown) => accepted("POST", `${component}/dimension-rules`, rule);
    const plain = { required: true, allowedOptionIds: [], appliesWhen: [] };
    expect(await add({ dimensionId: first, required: true })).toEqual({ dimensionId: first, ...plain });
    expect(await add({ dimensionId: second, required: true, appliesWhen: null })).toEqual({
      dimensionId: second,
      ...plain,
    });
    const appliesWhen = [{ dimensionId: first, optionIds: [option] }];
    expect(await add({ dimensionId: third, required: true, appliesWhen })).toEqual({
      dimensionId: third,
      ...plain,
      appliesWhen,
    });
  });
});

describe("the rules of a Blueprint", () => {
  async function withBlueprint() {
    const api = harness();
    const blueprintId = createId("bpr");
    await api.accepted("POST", "/blueprints", { blueprintId, key: "card", name: "Card" });
    return { ...api, blueprint: `/blueprints/${blueprintId}` };
  }

  it.each([
    [undefined, "fieldRules must be a list of rules."],
    [{}, "fieldRules must be a list of rules."],
    ["", "fieldRules must be a list of rules."],
    [[null], "fieldRules[0].fieldId must start with fld_."],
    [[{ fieldId: "dim_1", required: true }], "fieldRules[0].fieldId must start with fld_."],
    [[{ fieldId: "fld_1", required: true }, { fieldId: "fld_2" }], "fieldRules[1].required must be true or false."],
    [[{ fieldId: "fld_1", required: "yes" }], "fieldRules[0].required must be true or false."],
  ])("refuses the field rules %j", async (fieldRules, told) => {
    const { blueprint, refused } = await withBlueprint();
    await refused("PUT", `${blueprint}/fields`, { fieldRules }, told);
  });

  it.each([
    [undefined, "canonicalDimensionOrder must start with dim_."],
    [null, "canonicalDimensionOrder must start with dim_."],
    ["", "canonicalDimensionOrder must start with dim_."],
    ["dim_1", "canonicalDimensionOrder must start with dim_."],
    [{}, "canonicalDimensionOrder must start with dim_."],
    [[1], "canonicalDimensionOrder[0] must start with dim_."],
    [["dim_1", "fld_1"], "canonicalDimensionOrder[1] must start with dim_."],
  ])("refuses the order %j", async (order, told) => {
    const { blueprint, refused } = await withBlueprint();
    await refused("PUT", `${blueprint}/product-resolution-rules`, { canonicalDimensionOrder: order }, told);
  });

  it("stores the rules it stored before", async () => {
    const { blueprint, accepted } = await withBlueprint();
    const [fieldId, dimensionId] = [createId("fld"), createId("dim")];
    const fieldRules = [{ fieldId, required: true }];
    expect(await accepted("PUT", `${blueprint}/fields`, { fieldRules })).toEqual({ fieldRules });
    expect(await accepted("PUT", `${blueprint}/fields`, { fieldRules: [] })).toEqual({ fieldRules: [] });
    const dimensionRules = [{ dimensionId, required: true, allowedOptionIds: [], appliesWhen: [] }];
    expect(await accepted("PUT", `${blueprint}/dimensions`, { dimensionRules })).toEqual({ dimensionRules });
    const order = { canonicalDimensionOrder: [dimensionId] };
    expect(await accepted("PUT", `${blueprint}/product-resolution-rules`, order)).toEqual(order);
    const spaced = { canonicalDimensionOrder: [` ${dimensionId} `] };
    expect(await accepted("PUT", `${blueprint}/product-resolution-rules`, spaced)).toEqual(order);
  });
});

describe("the parent of a Category", () => {
  const itself = "A Category cannot be its own parent.";
  const loop = "The parent you chose is already below this Category. Choose another parent, or none.";

  function tree() {
    const api = harness();
    const about = { key: "singles", name: "Singles" };
    const create = async (parentCategoryId?: string) => {
      const categoryId = createId("ctg");
      await api.accepted("POST", "/categories", { categoryId, ...about, parentCategoryId });
      return categoryId;
    };
    const place = (categoryId: string, parentCategoryId: string | null) =>
      api.accepted("PUT", `/categories/${categoryId}`, { ...about, parentCategoryId });
    const misplace = (categoryId: string, parentCategoryId: string, told: string) =>
      api.refused("PUT", `/categories/${categoryId}`, { ...about, parentCategoryId }, told);
    return { ...api, about, create, place, misplace };
  }

  it("is not the Category itself", async () => {
    const { about, create, misplace, refused } = tree();
    const categoryId = createId("ctg");
    await refused("POST", "/categories", { categoryId, ...about, parentCategoryId: categoryId }, itself);
    const made = await create();
    await misplace(made, made, itself);
  });

  it("is not below the Category, at any depth", async () => {
    const { create, place, misplace } = tree();
    const top = await create();
    const middle = await create(top);
    const low = await create(middle);
    await misplace(top, middle, loop);
    await misplace(top, low, loop);
    await place(low, top);
    await place(middle, low);
    await misplace(top, middle, loop);
    await place(top, null);
  });

  it("is not a Category that already names a new one as its parent", async () => {
    const { about, create, refused } = tree();
    const categoryId = createId("ctg");
    const below = await create(categoryId);
    await refused("POST", "/categories", { categoryId, ...about, parentCategoryId: below }, loop);
  });

  it("can be taken out of a loop that is already stored", async () => {
    const { create, place, eventStore } = tree();
    const first = await create();
    const second = await create(first);
    const third = await create(second);
    await eventStore.appendToStream({
      streamId: `catalog.category-${first}`,
      expectedVersion: "any",
      context,
      events: [
        {
          eventType: "catalog.category.revised",
          payload: {
            key: "singles",
            name: english("Singles"),
            description: english(""),
            parentCategoryId: second,
            displayOrder: 0,
          },
        },
      ],
    } as never);
    // One that hangs below the loop is not part of it.
    await place(third, first);
    await place(first, null);
    await place(second, first);
  });
});
