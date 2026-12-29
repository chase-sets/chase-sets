import type { Bench } from "./bench";
import { id, insert } from "./callers";
import { sides } from "./databases";
import { match, matches, seen, submitted, submittedOne } from "./marketplace-offer-reads";
import { offer, offers } from "./marketplace-offers";
import { raw } from "./marketplace-words";
import * as reads from "./payments-reads";
import { ago, day } from "./times";

export const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, "marketplace").query(sql, [...values]);
};

/** Puts one document of a policy in force alone, or none. The TypeScript API keeps one for up to a second. */
export async function inForce(bench: Bench, policyKey: string, value: unknown) {
  const document = id("pol", 7);
  await everywhere(bench, "DELETE FROM platform_policy_documents WHERE policy_key = $1 OR document_id = $2", [
    policyKey,
    document,
  ]);
  if (value !== null)
    for (const side of sides)
      await insert(bench.databases.on(side, "marketplace"), "platform_policy_documents", {
        document_id: document,
        policy_key: policyKey,
        context_name: "marketplace",
        schema_summary: "parity",
        status: "active",
        value,
        effective_from: ago(day),
        created_at: ago(day),
        updated_at: ago(day),
      });
  await new Promise((resolve) => setTimeout(resolve, 1_100));
}

/** Pages of offers nobody can count, and offers no command stores. */
export async function unreadOffers(bench: Bench) {
  const { compare, at } = bench;
  for (const path of [submitted, matches])
    for (const query of ["limit=ten", "limit=250.5", "limit=Infinity", "offset=1.5", "offset=Infinity"])
      await compare.same(`${path} by ${query}`, 400, at(`${path}?${query}`, "owner"));
  const change = (column: string, value: unknown, n: number) =>
    everywhere(bench, `UPDATE marketplace_offer_pages SET ${column} = $1 WHERE offer_id = $2`, [value, offer(n)]);
  const { graded, dear } = offers;
  await change("selected_options", "[null]", graded);
  for (const [name, path, caller] of [
    ["the list", submitted, "stranger"],
    ["the offer", submittedOne(graded), "stranger"],
    ["the open offer", seen(graded), "owner"],
    ["the matches", matches, "owner"],
    ["the match", match(graded), "owner"],
  ] as const)
    await reads.unread(bench, `${name} with an option that is none`, at(path, caller), 500);
  for (const options of ['["text", 1]', "[[]]"]) {
    await change("selected_options", options, graded);
    await compare.same(`a match with the options ${options}`, 200, at(match(graded), "owner"));
  }
  await change("selected_options", JSON.stringify(raw), graded);
  // So much more than the listing asks for that how much is told as the largest whole number there is.
  await change("price_amount", "9999999999.99", dear);
  for (const path of [matches, match(dear)])
    await compare.same(`${path} at a price far too high`, 200, at(path, "owner"));
  await change("price_amount", "99999.99", dear);
  await compare.same("the matches at the price before", 200, at(matches, "owner"));
}
