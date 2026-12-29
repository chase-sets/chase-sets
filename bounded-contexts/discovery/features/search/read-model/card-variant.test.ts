import { readFileSync } from "node:fs";
import { catalogSeedIds } from "@chase-sets/catalog-seed";
import { describe, expect, it } from "vitest";
import { cardVariantColumnSql, cardVariantValueSql } from "./card-variant";
import { similarItemsReaderViewSql } from "./similar-items-reader-views";
import { discoverySuggestionReaderViewSql } from "./suggestion-reader-view";

const source = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").replaceAll("\r\n", "\n");

describe("the printing of a listed item", () => {
  it("reads the Card Variant field of cards only, so a sealed product's form key is never returned", () => {
    const value = cardVariantValueSql("printed");
    const { blueprints, fields } = catalogSeedIds;
    expect(value).toContain(`"${fields.cardVariant}"`);
    for (const [name, id] of Object.entries(blueprints)) {
      expect(value.includes(`'${id}'`), name).toBe(!name.endsWith("SealedProduct"));
    }
  });

  it("is the same SQL in the native readers", () => {
    const column = cardVariantColumnSql("discovery_search_items.catalog_item_id");
    const beforeId = cardVariantColumnSql("|").split("|")[0]!;
    expect(source("./search-paging/src/lexical.rs")).toContain(`r#"${beforeId}"#`);
    expect(source("./suggestion-backend/src/lib.rs")).toContain(`r#"${cardVariantValueSql("printed")}"#`);
    for (const read of ["category", "semantic"]) {
      expect(source(`./similar-items-backend/examples/incumbent/${read}.sql`)).toContain(column);
    }
    const rebuild = source("./search-projection-backend/src/apply/rebuild.rs");
    expect(rebuild).toContain(`r#"${similarItemsReaderViewSql}"#`);
    expect(rebuild).toContain(`r#"${discoverySuggestionReaderViewSql}"#`);
  });
});
