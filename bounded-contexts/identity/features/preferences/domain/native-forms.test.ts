import { readFileSync } from "node:fs";
import { format } from "prettier";
import { expect, it } from "vitest";
import { canonicalPreferenceChanges } from "./domain";

const folder = "../../accounts/api/identity-api/src/preference_forms";
const written = (told: unknown) => format(JSON.stringify(told), { parser: "json", printWidth: 120 });
const order = (left: string, right: string) => (left < right ? -1 : 1);
const formOf = (field: "locale" | "timeZone", text: string) => {
  try {
    return canonicalPreferenceChanges({ [field]: text })[field]!;
  } catch {
    return null;
  }
};

// The native API host stores a language and a time zone in the form these files give. What they say comes from
// this Node, so a newer one may change them. To renew them, run this file with `--update=all`. In CI a difference
// only fails.
it("gives the native API host the form of each time zone", async () => {
  const file = new URL(`${folder}/time-zones.json`, import.meta.url);
  const before = JSON.parse(readFileSync(file, "utf8")) as Record<string, string[]>;
  const names = [...Object.entries(before).flat(2), ...Intl.supportedValuesOf("timeZone")];
  const zones = new Map<string, Set<string>>();
  for (const name of names) {
    const form = formOf("timeZone", name);
    expect(form, name).not.toBeNull();
    // Case says nothing.
    expect([formOf("timeZone", name.toLowerCase()), formOf("timeZone", name.toUpperCase())], name).toEqual([
      form,
      form,
    ]);
    expect(formOf("timeZone", form!), name).toBe(form);
    zones.set(form!, (zones.get(form!) ?? new Set()).add(name));
  }
  const told = [...zones].map(([form, all]) => [form, [...all].filter((name) => name !== form).sort(order)] as const);
  const text = await written(Object.fromEntries(told.sort(([left], [right]) => order(left, right))));
  await expect(text).toMatchFileSnapshot(`${folder}/time-zones.json`);
});

const letters = [..."abcdefghijklmnopqrstuvwxyz"];
const pairs = letters.flatMap((first) => letters.map((second) => first + second));
const codes = [...pairs, ...pairs.flatMap((pair) => letters.map((third) => pair + third))];
const regions = [
  ...pairs.map((pair) => pair.toUpperCase()),
  ...[...Array(1000).keys()].map((n) => `${n + 1000}`.slice(1)),
];
const more = [
  ...[
    "EN-us",
    "en_US",
    "zh-hans-cn",
    "zh-Hant-TW",
    "sr-Latn-RS",
    "en-Qaai",
    "sh-Cyrl",
    "mo-MD",
    "es-419",
    "TW",
    "tw-GH",
  ],
  ...[
    "hy-SU",
    "uz-Latn-SU",
    "az-Arab-SU",
    "de-1996",
    "sl-1994-rozaj",
    "sl-rozaj-biske-1994",
    "de-1996-1996",
    "hy-arevmda",
  ],
  ...["ja-Latn-hepburn-heploc", "sv-aaland", "ca-ES-valencia", "no-nynorsk", "no-bokmal", "zh-guoyu", "zh-hakka"],
  ...[
    "zh-cmn",
    "zh-min-nan",
    "no-bok",
    "en-GB-oed",
    "en-",
    "-en",
    "en--US",
    "en-12",
    "en-1234",
    "en-0abc",
    "en-abcd-efgh",
  ],
  ...["en-abc-def", "abcd", "abcdefghi", "en US", "en.UTF-8", "\u00c9N", "root", "*", "not a language", "en\u2013US"],
];

// Regions that were split up, where the language and its script say which part is meant.
const split = ["ar", "az", "cs", "hy", "ka", "mo", "nl", "pap", "ru", "sh", "sk", "sr", "tg", "uz", "zza"].flatMap(
  (language) =>
    ["Arab", "Cyrl", "Latn"].flatMap((script) =>
      ["SU", "YU", "CS", "AN", "NT"].map((region) => `${language}-${script}-${region}`),
    ),
);

it("holds the native API host to the form of each language", async () => {
  // A code that is not here has its own form, and a region leaves the language as it is.
  const changed = codes.map((code) => [code, formOf("locale", code)] as const).filter(([code, form]) => form !== code);
  const moved = regions
    .flatMap((region) => ["en", "ru"].map((language) => `${language}-${region}`))
    .map((tag) => [tag, formOf("locale", tag)] as const)
    .filter(([tag, form]) => form !== tag);
  const tags = [...more, ...split].map((tag) => [tag, formOf("locale", tag)] as const);
  const told = {
    codes: Object.fromEntries(changed),
    regions: Object.fromEntries(moved),
    tags: Object.fromEntries(tags),
  };
  await expect(await written(told)).toMatchFileSnapshot(`${folder}/languages.json`);
});
