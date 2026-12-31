import type { Subject } from "./bench";
import { seedCatalog } from "./catalog-fixtures";

/** The routes that decide what a promotion decides, under their own name in the native host. */
export const catalogPromotions: Subject = {
  context: "catalog",
  mount: "catalog-promotions",
  // Its seed says there which requests rest on what an item is in.
  others: ["marketplace"],
  grants: {
    catalog: [
      // The lock on how providers are read asks for more than the right to read it.
      "SELECT, UPDATE ON catalog_provider_integration_profile_versions",
      "SELECT, INSERT, UPDATE ON event_store_streams",
      "SELECT, INSERT ON event_store_events",
      "USAGE ON SEQUENCE event_store_events_global_position_seq",
    ],
  },
  seed: seedCatalog,
};
