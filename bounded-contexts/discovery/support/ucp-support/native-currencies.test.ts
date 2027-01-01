import { expect, it } from "vitest";
import { format } from "prettier";
import { formatMoney } from "@chase-sets/localization";
import { resolveUcpCurrency } from "./catalog";

const folder = "../../features/item-detail/api/discovery-api/src/agents";
const currencies = Intl.supportedValuesOf("currency");
const written = (told: unknown) => format(JSON.stringify(told), { parser: "json", printWidth: 120 });

// The native API host prices what agents are told by these files. To renew them, run this file with `--update=all`.
// In CI a difference only fails.
it("gives the native API host the currencies agents may ask in", async () => {
  const known = currencies.map((code) => [code, resolveUcpCurrency(code)?.exponent] as const);
  expect(known.filter(([, exponent]) => exponent === undefined)).toEqual([]);
  await expect(await written(Object.fromEntries(known))).toMatchFileSnapshot(`${folder}/currencies.json`);
});

it("gives the native API host the signs prices are shown with", async () => {
  const shown = currencies.map((code) => [code, formatMoney("1.00", code)] as const);
  expect(shown.filter(([, price]) => !price.endsWith("1.00"))).toEqual([]);
  // Any other currency is shown by its code.
  const signs = shown.map(([code, price]) => [code, price.slice(0, -"1.00".length)]);
  const own = signs.filter(([code, sign]) => sign !== `${code}\u00a0`);
  await expect(await written(Object.fromEntries(own))).toMatchFileSnapshot(`${folder}/signs.json`);
});
