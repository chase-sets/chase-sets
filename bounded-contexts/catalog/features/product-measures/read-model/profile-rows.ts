import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { ProductMeasureSnapshot } from "@chase-sets/product-measures";
import type { ProductMeasureProfile } from "../domain/profile";

/**
 * The status of a profile that matches Field values. Releases before that match existed ignore the values, and
 * would size every sealed product by such a profile's Blueprint; they skip every status but `active`. An older
 * worker reads these rows while a release replaces it and after a rollback.
 */
export const activeByFieldStatus = "active-by-field";

/** The row that every reader of a profile's size uses. The resolver skips an archived one. */
export async function saveProductMeasureProfile(
  db: PgQueryable,
  profile: ProductMeasureProfile,
  measureRevision = 1,
  archived = false,
): Promise<void> {
  const measure: Omit<ProductMeasureSnapshot, "catalogItemId" | "productId" | "selectedOptions"> = {
    measureVersion: `${profile.key}:v${measureRevision}`,
    unitLengthInches: profile.unitLengthInches,
    unitWidthInches: profile.unitWidthInches,
    unitHeightInches: profile.unitHeightInches,
    unitWeightOunces: profile.unitWeightOunces,
    physicalFlags: [...profile.physicalFlags],
    stackBehavior: profile.stackBehavior,
    source: "profile",
    confidence: profile.confidence,
  };
  const active = profile.matchFieldValues.length > 0 ? activeByFieldStatus : "active";

  await db.query(
    `INSERT INTO catalog_product_measure_profiles (
       profile_id,
       key,
       name,
       status,
       match_blueprint_id,
       match_category_ids,
       match_selected_options,
       measure_snapshot,
       precedence,
       match_field_values,
       updated_at
     ) VALUES ($1, $2, $3, $10, $4, $5, $6, $7, $8, $9, now())
     ON CONFLICT (profile_id) DO UPDATE SET
       key = EXCLUDED.key,
       name = EXCLUDED.name,
       status = EXCLUDED.status,
       match_blueprint_id = EXCLUDED.match_blueprint_id,
       match_category_ids = EXCLUDED.match_category_ids,
       match_selected_options = EXCLUDED.match_selected_options,
       measure_snapshot = EXCLUDED.measure_snapshot,
       precedence = EXCLUDED.precedence,
       match_field_values = EXCLUDED.match_field_values,
       updated_at = EXCLUDED.updated_at`,
    [
      profile.profileId,
      profile.key,
      profile.name,
      profile.matchBlueprintId,
      JSON.stringify(profile.matchCategoryIds),
      JSON.stringify(profile.matchSelectedOptions),
      JSON.stringify(measure),
      profile.precedence,
      JSON.stringify(profile.matchFieldValues),
      archived ? "archived" : active,
    ],
  );
}
