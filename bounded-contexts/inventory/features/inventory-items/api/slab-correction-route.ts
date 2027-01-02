import { t } from "@chase-sets/localization";
import { Hono, type Context } from "hono";
import type { InventoryApiEnv } from "../../../api";
import { closedRequest } from "../../../support/runtime-support/common";
import type { SlabCorrectionServices } from "./slab-correction";

const maximumText = 200;

/** Reads and corrects the company, grade and certification number of one graded card. */
export function inventorySlabCorrectionRoutes(corrections: SlabCorrectionServices | undefined) {
  const app = new Hono<InventoryApiEnv>();
  const refuse = (c: Context<InventoryApiEnv>, code: string, message: string, status: 400 | 403 | 404 | 503) =>
    c.json({ error: { code, message } }, status);
  const notFound = (c: Context<InventoryApiEnv>) =>
    refuse(c, "not_found", t("inventory.features.inventoryItems.api.route.inventory.item.not.found"), 404);
  const unavailable = (c: Context<InventoryApiEnv>) =>
    refuse(c, "slab_correction_unavailable", t("inventory.slab.correction.unavailable"), 503);
  const item = (c: Context<InventoryApiEnv>) => ({
    accountId: c.get("actor").accountId,
    itemId: c.req.param("id") ?? "",
  });

  app.get("/:id/slab-correction", async (c) => {
    if (!corrections) return unavailable(c);
    const view = await corrections.readSlabCorrection(item(c), c.get("context"));
    return view ? c.json(view) : notFound(c);
  });

  // Correcting a card also ends its listings and makes a new draft.
  const barred = (c: Context<InventoryApiEnv>) =>
    c.get("actor").permissions.includes("listings.manage")
      ? null
      : refuse(c, "authorization_forbidden", "Forbidden.", 403);

  app.post("/:id/slab-correction", async (c) => {
    const refused = barred(c);
    if (refused) return refused;
    if (!corrections) return unavailable(c);
    const details = parseDetails(await c.req.json().catch(() => null));
    if (!details) return refuse(c, "validation_failed", t("inventory.slab.correction.invalid"), 400);
    const result = await corrections.correctSlab({ ...item(c), ...details }, c.get("context"));
    return result ? c.json(result) : notFound(c);
  });

  app.post("/:id/slab-correction/draft", async (c) => {
    const refused = barred(c);
    if (refused) return refused;
    if (!corrections) return unavailable(c);
    const listing = await corrections.remakeSlabDraft(item(c), c.get("context"));
    return listing ? c.json(listing) : notFound(c);
  });

  return app;
}

function parseDetails(
  value: unknown,
): Readonly<{ companyOptionId: string; gradeOptionId: string; certificationNumber: string | null }> | null {
  const text = (given: unknown): given is string => typeof given === "string" && given.length <= maximumText;
  try {
    const {
      companyOptionId,
      gradeOptionId,
      certificationNumber = null,
    } = closedRequest(value, ["companyOptionId", "gradeOptionId", "certificationNumber"]);
    return text(companyOptionId) && text(gradeOptionId) && (certificationNumber === null || text(certificationNumber))
      ? { companyOptionId, gradeOptionId, certificationNumber }
      : null;
  } catch {
    return null;
  }
}
