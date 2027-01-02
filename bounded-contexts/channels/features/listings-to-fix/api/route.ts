import { Hono } from "hono";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { ChannelsApiEnv } from "../../../api";
import { isListingToFixReason } from "../domain/reasons";
import { readListingsToFix, readListingToFixCursor } from "../read-model/queries";

export function listingsToFixRoutes(db: PgQueryable) {
  const app = new Hono<ChannelsApiEnv>();
  app.get("/", async (c) => {
    const { connection, reason, cursor } = c.req.query();
    const after = cursor ? readListingToFixCursor(cursor) : undefined;
    if (after === null || (reason && !isListingToFixReason(reason)) || connection?.includes("\u0000"))
      return c.json({ error: { code: "invalid-input", message: "invalid-input" } }, 400);
    c.header("Cache-Control", "no-store");
    return c.json(
      await readListingsToFix(db, {
        accountId: c.get("actor").accountId,
        ...(connection ? { connectionId: connection } : {}),
        ...(reason && isListingToFixReason(reason) ? { reason } : {}),
        ...(after ? { after } : {}),
      }),
    );
  });
  return app;
}
