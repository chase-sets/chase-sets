import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { errorHandler } from "@chase-sets/platform-runtime/error-handler";
import { createId } from "@chase-sets/primitives/typed-ids";
import type { CatalogAuthoringEnv } from "../../../support/authoring-support/api";
import { decideCategory, evolveCategory, initialCategoryState, type CategoryEvent } from "../domain/domain";
import { categoryRoutes } from "./route";
import type { CategoryServices } from "./runtime";

const context = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: "usr_test" as never, forAccountId: "acc_test" as never },
};
const name = { defaultLocale: "en", values: { en: "Singles" } };
const message = "displayOrder must be a whole number between -2147483648 and 2147483647.";

function harness() {
  const memory = createInMemoryEventStore();
  const aggregate = createAggregateCommandHandler({
    eventStore: memory.eventStore,
    codec: createPassthroughDomainEventCodec<CategoryEvent>(),
    initialState: () => initialCategoryState,
    evolve: evolveCategory,
    decide: decideCategory,
  });
  const app = new Hono<CatalogAuthoringEnv>();
  app.use("*", async (c, next) => {
    c.set("context", context);
    await next();
  });
  app.onError(errorHandler);
  app.route("/", categoryRoutes({ commandHandler: aggregate.commandHandler } as CategoryServices, {} as never));
  const send = (method: "POST" | "PUT", path: string, body: unknown) =>
    app.request(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { memory, send };
}

describe("category HTTP display order", () => {
  it("creates and revises with an int32 display order and keeps the defaults when it is absent or null", async () => {
    const { memory, send } = harness();
    const categoryId = createId("ctg");
    expect((await send("POST", "/", { categoryId, key: "singles", name })).status).toBe(201);
    expect((await send("PUT", `/${categoryId}`, { key: "singles", name, displayOrder: 2147483647 })).status).toBe(200);
    expect((await send("PUT", `/${categoryId}`, { key: "singles", name, displayOrder: null })).status).toBe(200);
    expect(memory.readAllEvents().map((event) => event.payload.displayOrder)).toEqual([0, 2147483647, 2147483647]);
  });

  it.each([["7"], [" +007 "], [1.5], [2147483648], [-2147483649], [true]])(
    "refuses display order %j with a 400 and appends nothing",
    async (displayOrder) => {
      const { memory, send } = harness();
      const categoryId = createId("ctg");
      const created = await send("POST", "/", { categoryId, key: "singles", name, displayOrder });
      expect(created.status).toBe(400);
      expect(await created.json()).toMatchObject({ error: { message } });
      expect(memory.readAllEvents()).toHaveLength(0);

      expect((await send("POST", "/", { categoryId, key: "singles", name, displayOrder: 3 })).status).toBe(201);
      const revised = await send("PUT", `/${categoryId}`, { key: "singles", name, displayOrder });
      expect(revised.status).toBe(400);
      expect(await revised.json()).toMatchObject({ error: { message } });
      expect(memory.readAllEvents().map((event) => event.payload.displayOrder)).toEqual([3]);
    },
  );
});
