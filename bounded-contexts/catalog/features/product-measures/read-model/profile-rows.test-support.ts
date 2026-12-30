import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { ProductMeasureProfileInput } from "../domain/profile";
import { saveProductMeasureProfile } from "./profile-rows";

/** Stores a profile's row alone, for tests of its readers. It may match every Product, which no command allows. */
export function saveTestProfile(db: PgQueryable, profile: ProductMeasureProfileInput, measureRevision = 1) {
  return saveProductMeasureProfile(
    db,
    {
      matchBlueprintId: null,
      matchCategoryIds: [],
      matchSelectedOptions: [],
      matchFieldValues: [],
      precedence: 100,
      ...profile,
    },
    measureRevision,
  );
}
