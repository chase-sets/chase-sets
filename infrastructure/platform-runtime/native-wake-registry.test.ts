import { Hono } from "hono";
import { format } from "prettier";
import { expect, it } from "vitest";
import { createProjectionOperationsRoutes } from "./projection-operations-routes";

const file =
  "../../bounded-contexts/platform-operations/features/projection-operations/api/platform-control-api/src/wake-registry.json";

// The native API host tells operators what the wake registry says, and has it from this list. To
// renew it, run this file with `-u`. In CI a difference only fails.
it("gives the native API host what the wake registry says", async () => {
  const app = new Hono<{ Variables: { actor: unknown } }>();
  app.use(async (c, next) => {
    c.set("actor", { permissions: ["projection-operations.view"] });
    await next();
  });
  app.route(
    "/",
    createProjectionOperationsRoutes({} as never, {
      deriveProjectionTriage: () => ({
        attentionItems: [],
        repairQueue: [],
        activeWorkerCount: 0,
        staleWorkerCount: 0,
      }),
      deriveWakeAttentionItems: () => [],
    }) as never,
  );
  const answer = await app.request("/wake-status");
  expect(answer.status).toBe(200);
  const { rollout, migration, origins } = (await answer.json()) as Readonly<{
    rollout: Readonly<{ summary: unknown; sources: readonly unknown[] }>;
    migration: Readonly<{ projections: readonly unknown[] }>;
    origins: readonly unknown[];
  }>;
  expect([rollout.sources, migration.projections, origins].map(({ length }) => length > 0)).toEqual([true, true, true]);
  const said = { rollout: { summary: rollout.summary, sources: rollout.sources }, migration, origins };
  await expect(await format(JSON.stringify(said), { parser: "json", printWidth: 120 })).toMatchFileSnapshot(file);
});
