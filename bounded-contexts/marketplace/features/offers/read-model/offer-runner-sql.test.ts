import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { listOfferMatchesForSellers } from "./queries";

const source = readFileSync(new URL("./offer-runner/src/matches.rs", import.meta.url), "utf8").replaceAll("\r\n", "\n");

/** A raw string constant of the native runner. */
function constant(name: string) {
  const text = new RegExp(`pub const ${name}: &str = r#"([^]*?)"#;`, "u").exec(source)?.[1];
  if (text === undefined) throw new Error(`the native runner has no ${name}`);
  return text;
}

it("gives the native offer runner the statement listOfferMatchesForSellers sends, with its columns named", async () => {
  const sent: { sql: string; values?: readonly unknown[] }[] = [];
  const db = {
    query: async (sql: string, values?: readonly unknown[]) => {
      sent.push({ sql, values });
      return { rows: [] };
    },
  } as unknown as PgQueryable;
  await listOfferMatchesForSellers(db, "ofr_1", ["acc_1", "acc_2"]);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.values).toEqual(["ofr_1", ["acc_1", "acc_2"]]);

  // The runner reads the offer's columns by name, the price as node-postgres's text.
  const columns = /^SELECT ([^]*?), COALESCE\(availability/u.exec(constant("OFFER_SQL"))?.[1];
  expect(columns?.split(", ").every((column) => column.startsWith("offer."))).toBe(true);
  const text = sent[0]!.sql.replaceAll("\r\n", "\n");
  expect(text.split("offer.*,")).toHaveLength(2);
  expect(constant("MATCHES_SQL")).toBe(text.replace("offer.*,", () => `${columns},`));
});
