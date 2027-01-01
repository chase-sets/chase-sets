import { everyCaller, type Bench } from "./bench";
import type { CallerName } from "./callers";
import { addTo, after } from "./catalog-imports";

type Row = Readonly<Record<string, unknown>>;

const admin = "platform admin";
const path = "/scope-sync-batches/resolve-held-sets";
const unit = (game: string) => `tcgplayer:${game}:single-card:source-observation-import`;

const record = (name: string, domain: string, kind: string): Row => ({
  scope_record_id: `csr_held_${name}`,
  product_domain: domain,
  scope_kind: kind,
  reference_type_key: kind,
  reference_record_id: `ref_held_${name}`,
  reference_record_key: `held-${name}`,
  name: `Held ${name}`,
  language_editions: ["en"],
  lifecycle_status: "active",
  updated_at: after(1),
});
const records: readonly Row[] = [
  record("magic", "magic", "set"),
  record("again", "magic", "expansion"),
  record("pokemon", "pokemon", "expansion"),
  record("yugioh", "yugioh", "set"),
  record("piece", "one-piece", "series"),
  // What a record says of its game is told, also where the unit is of another.
  record("lorcana", "pokemon", "product-line"),
];

const observation = (game: string, external_id: string, label: string, more: Row = {}): Row => ({
  provider_key: "tcgplayer",
  unit_key: unit(game),
  scope_kind: "set",
  source_query_kind: "list",
  language_code: "en",
  external_id,
  label,
  observation_hash: "h",
  scan_id: "scan",
  scanned_at: after(1),
  first_observed_at: after(1),
  ...more,
});
const observations: readonly Row[] = [
  observation("mtg", "held-shared", "Held Shared"),
  observation("pokemon", "held-shared", " held  SHARED ", { scope_kind: "expansion" }),
  observation("mtg", "held-two-a", "Held Two"),
  observation("mtg", "held-two-b", "held two"),
  observation("mtg", "held-kinds", "Held Kinds"),
  observation("mtg", "held-kinds", "Held Kinds", { scope_kind: "expansion" }),
  observation("mtg", "held-twice", "Held Twice"),
  observation("mtg", "held-one-of-two", "Held One Of Two"),
  observation("yugioh", "Held \u00c9tude", "Held \u00c9tude"),
  observation("yugioh", "held-none", "Held None"),
  observation("one-piece", "held-waits", "Held Waits"),
  observation("one-piece", "held-gone", "Held Gone"),
  observation("lorcana", "held-lorcana", "Held Lorcana"),
  // None of these is looked at.
  observation("mtg", "held-series", "Held Series", { scope_kind: "series" }),
  observation("mtg", "held-japanese", "Held Japanese", { language_code: "ja" }),
  observation("mtg", "held-else", "Held Else", { provider_key: "scryfall" }),
];

const mapping = (n: number, name: string, game: string, more: Row = {}): Row => ({
  mapping_id: `psm_held_${n}`,
  scope_record_id: `csr_held_${name}`,
  provider_key: "tcgplayer",
  unit_key: unit(game),
  confidence: "exact",
  review_status: "accepted",
  policy_version: "provider-scope-mapping-v1",
  proposed_at: after(n),
  updated_at: after(n),
  ...more,
});
const mappings: readonly Row[] = [
  mapping(1, "magic", "mtg", { set_name: "held-shared", set_id: "something else" }),
  mapping(2, "pokemon", "pokemon", { set_id: "held-shared", review_status: "auto-accepted" }),
  mapping(3, "yugioh", "yugioh", { set_name: "Held \u00c9tude" }),
  mapping(4, "piece", "one-piece", { set_name: "held-waits", review_status: "proposed" }),
  mapping(5, "missing", "one-piece", { set_name: "held-gone" }),
  mapping(6, "lorcana", "lorcana", { set_name: "held-lorcana" }),
  mapping(7, "again", "mtg", { set_name: "held-twice" }),
  mapping(8, "yugioh", "mtg", { set_name: "held-twice", review_status: "auto-accepted" }),
  mapping(9, "piece", "mtg", { set_name: "held-one-of-two" }),
  mapping(10, "pokemon", "mtg", { set_name: "held-one-of-two", review_status: "rejected" }),
];

const kind = "multipart/form-data; boundary=held-1";
const file = 'name="file"; filename="held.csv"';
const parts = (...of: readonly (readonly [said: string, text: string | Buffer])[]) =>
  Buffer.concat([
    ...of.flatMap(([said, text]) => [
      Buffer.from(`--held-1\r\nContent-Disposition: form-data; ${said}\r\n\r\n`),
      Buffer.from(text),
      Buffer.from("\r\n"),
    ]),
    Buffer.from("--held-1--\r\n"),
  ]);
const heading = "Product Line,Set Name\n";

/** Which sets somebody holds, by the file they export. */
export async function held(bench: Bench) {
  const { compare, at } = bench;
  await addTo(bench, "catalog_scope_records", records);
  await addTo(bench, "catalog_provider_scope_observations", observations);
  await addTo(bench, "catalog_provider_scope_mappings", mappings);

  const sent = (body: string | Buffer, type = kind, caller: CallerName = admin) =>
    at(path, caller, { method: "POST", body, headers: { "content-type": type } });
  type Options = Parameters<typeof compare.same>[3];
  const ask = (name: string, status: number, body: string | Buffer, type = kind, options: Options = {}) =>
    compare.same(`a file of sets ${name}`, status, sent(body, type), options);
  const csv = (name: string, text: string | Buffer, status = 200, options: Options = {}) =>
    ask(name, status, parts([file, text]), kind, options);

  await everyCaller(bench, "catalog.manage", [["POST", path, 400]]);

  const names = [
    ["Magic", "Held Shared"],
    ["  MAGIC ", " held   shared "],
    ["mtg", "Held Shared"],
    ["Pokemon", "Held Shared"],
    ["Pokemon TCG", "Held Shared"],
    ["Pokemon Japan", "Held Shared"],
    ["Pokemon", "Held Nothing"],
    ["Magic", "Held Two"],
    ["Magic", "Held Kinds"],
    ["Magic", "Held Twice"],
    ["Magic", "Held One Of Two"],
    ["Magic: The Gathering", "Held Series"],
    ["Magic", "Held Japanese"],
    ["Magic", "Held Else"],
    ["Yu-Gi-Oh!", "held \u00e9TUDE"],
    ["YuGiOh", "Held None"],
    ["One Piece Card Game", "Held Waits"],
    ["OPCG", "Held Gone"],
    ["Disney Lorcana", "\u00a0Held\u3000Lorcana"],
    ["", "Held Shared"],
    ["Magic", ""],
    ["Magic", '"Held, ""quoted"""'],
    ["magic", "Zebra"],
    ["Magic", "\u00c4pfel"],
    ["Magic", "apfel"],
    ["Magic", "Apfel 10"],
    ["Magic", "Apfel 9"],
    ["Magic", "co-op"],
    ["Magic", "coop"],
  ] as const;
  const rows = names.map(([line, set]) => `${line},${set}\n`).join("");
  const answers = await csv("of many games", heading + rows);
  const told = answers.typescript.json<{ totals: Readonly<Record<string, number>> }>().totals;
  compare.note("sets that are known", told.resolvedPairs === 7 ? null : `are ${JSON.stringify(told)}`);

  await csv("of nothing", "Set Name,Product Line");
  await csv("of nothing it knows", `${heading}Else,Held Shared\n`);
  await csv("of nothing that is mapped", `${heading}Yugioh,Held None\n`);
  await csv(
    "with short rows",
    '\ufeffSet Name,Other,Product Line\r\nHeld Shared,1,Magic\r\r\nHeld Shared\n"",,"Magic"',
  );
  await csv("sent with its kind", `${heading}Magic,Held Shared`);
  for (const [name, text] of [
    ["that is empty", ""],
    ["with a mark alone", "\ufeff"],
    ["without a heading", "\n"],
    ["with one column", "Product Line\nMagic"],
    ["with a column twice", "Product Line,Set Name,Product Line\n"],
    ["with a column in small letters", "product line,Set Name\n"],
    ["with an open quote", `${heading}"Magic,Held Shared\n`],
    ["with a quote in a cell", `${heading}Mag"ic",Held Shared\n`],
    ["with something behind a quote", `${heading}"Magic" ,Held Shared\n`],
    ["that is no text", Buffer.from([0x61, 0xe9])],
    ["with too many rows", heading + "Magic,Held Shared\n".repeat(100_001)],
  ] as const)
    await csv(name, text, 400);
  await csv("with as many rows as may be", heading + "Magic,Held Shared\n".repeat(100_000));

  const good = `${heading}Magic,Held Shared`;
  const whole = parts([file, good]);
  const raw = (text: string) => Buffer.from(text);
  const latin = Buffer.from(
    `--held-1\r\nContent-Disposition: form-data; ${file}\r\nContent-Type: \u00e9\r\n\r\n\r\n--held-1--`,
    "latin1",
  );
  for (const [name, body, type] of [
    ["that is no form", good, "text/csv"],
    ["without its boundary", whole, "multipart/form-data"],
    ["with another boundary", whole, "multipart/form-data; boundary=held-2"],
    ["without a body", "", kind],
    ["without a part", raw("--held-1--\r\n"), kind],
    ["that begins late", raw(`\r\n${whole.toString()}`), kind],
    ["that ends too soon", whole.subarray(0, -6), kind],
    ["with more behind it", raw(`${whole.toString()}\r\n`), kind],
    ["sent twice", parts([file, good], [file, good]), kind],
    ["with a field", parts([file, good], ['name="intent"', "resolve-held-sets"]), kind],
    ["after a field", parts(['name="intent"', "resolve-held-sets"], [file, good]), kind],
    ["by another name", parts(['name="held"; filename="held.csv"', good]), kind],
    ["as a field", parts(['name="file"', good]), kind],
    ["without a name", parts(['name="file"; filename=""', good]), kind],
    ["with a name in two pieces", parts(['name="file"; filename="a;b"', good]), kind],
    ["with a name without quotes", parts(["name=file; filename=held.csv", good]), kind],
    ["with a name twice", parts([`${file}; name="file"`, good]), kind],
    ["with another parameter", parts([`${file}; filename*="a"`, good]), kind],
    ["with another header", parts([`${file}\r\nContent-Length: 1`, good]), kind],
    ["with a header twice", parts([`${file}\r\ncontent-disposition: form-data`, good]), kind],
    ["with a header that is none", parts([`${file}\r\nheader`, good]), kind],
    ["with a header that is no text", latin, kind],
  ] as const satisfies readonly (readonly [string, string | Buffer, string])[])
    await ask(name, 400, body, type);
  await ask("with a long header", 413, parts([`${file}\r\nContent-Type: ${"a".repeat(8_192)}`, good]));
  await ask("without the end of a long header", 413, `--held-1\r\n${"a".repeat(8_300)}`);
  const quoted = 'Multipart/Form-Data; charset=x; BOUNDARY="held-1" ; more';
  await ask("whose boundary has quotes", 200, whole, quoted);
  await ask("with its kind", 200, parts([`${file}\r\nCONTENT-TYPE : text/csv`, good]));
  await ask("without a last line", 200, whole.subarray(0, -2));

  // What this host has no room for is answered by the TypeScript API behind it.
  const relayed = { relayed: true };
  const many = Array.from({ length: 10_001 }, (_, n) => `Else,Held ${n}\n`).join("");
  const long = `${heading}Magic,Held Shared\nMagic,Held Shared,${"x".repeat(9 << 20)}`;
  await csv("with more sets than are held here", heading + many, 200, relayed);
  await csv("of 9 MiB", long, 200, relayed);
  await csv("of 17 MiB", heading + "x".repeat(17 << 20), 413, relayed);

  await bench.restart({ PLATFORM_API_NATIVE_ANSWERS_MIB: "256" });
  await csv("with many sets, where there is more memory", heading + many);
  await csv("of 9 MiB, where there is more memory", long);
  await csv("of more than 16 MiB, where there is more memory", "x".repeat((16 << 20) + 1), 413);

  // One request holds no more than one connection.
  await bench.restart({ DATABASE_POOL_MAX: "1", DATABASE_POOL_CONNECTION_TIMEOUT_MS: "5000" });
  await csv("over one connection", heading + rows);
  await bench.restart();
}
