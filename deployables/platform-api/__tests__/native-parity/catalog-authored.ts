import type { Bench } from "./bench";
import { id } from "./callers";
import { changing, lives } from "./catalog-changes";
import { field, referenceRecord, referenceType, template, words } from "./catalog-fixtures";

/** What is no id of a kind. */
export const ids = (own: string, other: string) =>
  [
    ["none", undefined],
    ["null", null],
    ["a number", 1],
    ["of a field", other],
    ["only its kind", own.slice(0, 3)],
  ] as const;

export async function templates(bench: Bench) {
  const change = changing(bench);
  const made = id("dtp", 600);
  const about = {
    displayTemplateId: made,
    key: " Card Two ",
    name: " Card ",
    description: words,
    target: { kind: "blueprint", id: " bpt_2\n", more: 1 },
    priority: "2.9",
    titleTemplate: " {item.title}[ {field.hp}] ",
    subtitleTemplate: "\t{reference.Set.name} {field. Set } ",
  };
  const [create, revise] = [
    ["POST", "/display-templates"],
    ["PUT", `/display-templates/${made}`],
  ] as const;
  await change("revised before it is there", 400, revise, about);
  await change("published before it is there", 400, ["POST", `/display-templates/${made}/publish`]);
  await change("created", 201, create, about);
  await change("created again", 400, create, about);
  await change("created again at the other host", 400, create, about, { door: "back" });
  for (const [name, displayTemplateId] of ids(made, field.active))
    await change(`an id that is ${name}`, 400, create, { ...about, displayTemplateId });
  await change("a path of another kind", 400, ["PUT", `/display-templates/${field.active}`], about);

  // No two templates have one key.
  let n = 610;
  const another = (name: string, status: number, own: Readonly<Record<string, unknown>>) =>
    change(name, status, create, { ...about, displayTemplateId: id("dtp", (n += 1)), key: `another ${n}`, ...own });
  for (const [status, target] of [
    [400, undefined],
    [400, null],
    [400, "global"],
    [400, []],
    [201, {}],
    [201, { kind: null, id: 7 }],
    [201, { kind: ["global"] }],
    [201, { kind: "global", id: "bpt_1" }],
    [400, { kind: "Global" }],
    [400, { kind: "" }],
    [400, { kind: 1 }],
    [400, { kind: "category" }],
    [400, { kind: "category", id: " \ufeff" }],
    [400, { kind: "category", id: 7 }],
    [201, { kind: "category", id: "anything" }],
    [201, { kind: "reference-record", id: referenceRecord.active }],
    [201, { kind: "catalog-item", id: "itm_1" }],
  ] as const)
    await another(`for ${JSON.stringify(target)}`, status, { target });
  for (const priority of [
    undefined,
    null,
    "",
    " 7 ",
    "0x1f",
    "first",
    true,
    [5],
    {},
    -0.5,
    -7.9,
    2147483647,
    -2147483648,
  ])
    await another(`with the priority ${JSON.stringify(priority)}`, 201, { priority });
  for (const [status, own] of [
    [400, { titleTemplate: undefined }],
    [400, { titleTemplate: " " }],
    [400, { titleTemplate: "a {field. .b}" }],
    [400, { key: " " }],
    [400, { key: undefined }],
    [400, { name: null }],
    [201, { subtitleTemplate: undefined }],
    [201, { subtitleTemplate: " \n" }],
    [201, { subtitleTemplate: 7 }],
    [201, { description: undefined }],
    [201, { titleTemplate: "{field.b}{field.B}{field.a}{reference.a.c}{field.\u00e4}{field.a-1}{field}{x}{ }{}" }],
    [201, { titleTemplate: "a[b{field.b}[c{field.c}]d]e]{field.e}[{field.f}", subtitleTemplate: "{a{field.g}}" }],
    [201, { titleTemplate: "{field.\n x }\u{1f409}\u201c", subtitleTemplate: "[" }],
    [201, { titleTemplate: "[{field.a}]" }],
    // What is wrong first is told first.
    [400, { titleTemplate: "", key: "", name: "" }],
    [400, { key: "", name: "", target: { kind: "none" } }],
    [400, { name: "", target: { kind: "none" } }],
    [400, { titleTemplate: "", target: null }],
    [400, { titleTemplate: "{field. .b}", target: { kind: "category" } }],
  ] as const)
    await another(`with ${JSON.stringify(own)}`, status, own);

  const used = async (name: string, status: number, titleTemplate: string, subtitleTemplate: string | null = null) => {
    const displayTemplateId = id("dtp", (n += 1));
    await change(`${name}: created`, 201, create, {
      ...about,
      displayTemplateId,
      key: `used ${n}`,
      titleTemplate,
      subtitleTemplate,
    });
    await change(`${name}: published`, status, ["POST", `/display-templates/${displayTemplateId}/publish`]);
  };
  const inUse = { key: "card", name: "Card", target: {}, titleTemplate: "{field.set}" };
  for (const [status, title, subtitle] of [
    [200, "a"],
    [200, "{field.set}{item.title}{item.subtitle}", "{reference.set}{reference.set.key}{reference.set.name}"],
    [200, "{reference.set.attributes.code}{reference.set.attributes.a.b}"],
    [200, "{reference.set.relationship.part-of}{reference.set.relationship.follows.name}"],
    [400, "[a]"],
    [400, "{field.number}"],
    [400, "{field.SET}"],
    [400, "a", "{field.none}"],
    [400, "a[{field.none}]"],
    [400, "{field}"],
    [400, "{field.set.a}"],
    [400, "{item.name}"],
    [400, "{reference}"],
    [400, "{reference.series}"],
    [400, "{reference.set.code}"],
    [400, "{reference.set.attributes}"],
    [400, "{reference.set.attributes.a}"],
    [400, "{reference.set.relationship.none}"],
    [400, "{field.none}{reference.none}{x}"],
    [400, "{reference.set.attributes.a}{field.none}"],
  ] as const) {
    await used(`${title} and ${subtitle ?? "nothing"}`, status, title, subtitle);
    await change(
      `in use, revised as ${title} and ${subtitle ?? "nothing"}`,
      status,
      ["PUT", `/display-templates/${template.active}`],
      { ...inUse, titleTemplate: title, subtitleTemplate: subtitle },
    );
  }
  await change("revised", 200, revise, { ...about, titleTemplate: "{x}", target: { kind: "global" } });
  await change("revised at the other host", 200, revise, about, { door: "back" });
  const unknown = { ...inUse, titleTemplate: "{field.none}" };
  await change("revised when nobody uses it any more", 200, ["PUT", `/display-templates/${template.deprecated}`], {
    ...unknown,
    key: "graded",
  });
  await change("revised when all is over", 400, ["PUT", `/display-templates/${template.archived}`], unknown);
  await change("in use, of another kind and without a title", 400, ["PUT", `/display-templates/${template.active}`], {
    ...inUse,
    target: { kind: "none" },
    titleTemplate: "",
  });
  await change("made for its whole life", 201, create, {
    ...about,
    displayTemplateId: id("dtp", 601),
    key: "life",
    subtitleTemplate: null,
    titleTemplate: "{item.title}",
  });
  await lives(change, "display-templates", id("dtp", 601), "publish");
}

export async function referenceTypes(bench: Bench) {
  const change = changing(bench);
  const made = id("rft", 700);
  const about = {
    referenceTypeId: made,
    key: " Card Set ",
    name: " Set ",
    description: words,
    attributeKeys: [" Code ", "code", "b", "\u00e4", "Z", "a-1", "10", "9", "a.b"],
  };
  const [create, revise] = [
    ["POST", "/reference-types"],
    ["PUT", `/reference-types/${made}`],
  ] as const;
  await change("revised before it is there", 400, revise, about);
  await change("created", 201, create, about);
  await change("created again", 400, create, about);
  await change("created again at the other host", 400, create, about, { door: "back" });
  for (const [name, referenceTypeId] of ids(made, field.active))
    await change(`an id that is ${name}`, 400, create, { ...about, referenceTypeId });
  await change("a path of another kind", 400, ["PUT", `/reference-types/${referenceRecord.active}`], about);

  let n = 710;
  for (const [status, own] of [
    [201, { attributeKeys: undefined }],
    [201, { attributeKeys: null }],
    [201, { attributeKeys: "code" }],
    [201, { attributeKeys: { "0": "code" } }],
    [201, { attributeKeys: [] }],
    [400, { attributeKeys: ["a", " "] }],
    [400, { key: " " }],
    [400, { name: undefined }],
    [400, { key: "", name: "", attributeKeys: [""] }],
    [201, { description: undefined, more: 1 }],
  ] as const)
    await change(`with ${JSON.stringify(own)}`, status, create, {
      ...about,
      referenceTypeId: id("rft", (n += 1)),
      key: `another ${n}`,
      ...own,
    });
  await change("revised", 200, revise, { ...about, attributeKeys: ["later"], description: null });
  await change("revised at the other host", 200, revise, about, { door: "back" });
  const later = { name: "Later", attributeKeys: ["code"] };
  await change("the old one published", 200, ["POST", `/reference-types/${referenceType.old}/publish`]);
  await change("the old one revised", 200, ["PUT", `/reference-types/${referenceType.old}`], { ...later, key: "old" });
  for (const [which, status] of [
    ["deprecated", 200],
    ["archived", 400],
  ] as const)
    await change(`revised when it is ${which}`, status, ["PUT", `/reference-types/${referenceType[which]}`], {
      ...later,
      key: which,
    });
  await lives(change, "reference-types", made, "publish");
}

/** What a record can say of when it came out. */
const releaseDates = [
  [201, "2024-01-26"],
  [201, " 2024-02-29\u00a0"],
  [201, "2023/08/18"],
  [201, "1000-01-01T24:00z"],
  [201, "2024-01-26 10:00:00.123456789-0530"],
  [201, ""],
  [201, " "],
  [201, null],
  [201, 20240230],
  [201, ["2024-02-30"]],
  [400, "2024-02-30"],
  [400, "2023/02/29"],
  [400, "0999-12-31"],
  [400, "2024"],
  [400, "TBA"],
  [400, "2024/01/26T10:00"],
  [400, "2024-01-26T10:60"],
  [400, "2024-01-26T24:00:00.001"],
  [400, "2024-01-26T10:00+16:00"],
] as const;

export async function referenceRecords(bench: Bench) {
  const change = changing(bench);
  const made = id("ref", 800);
  const isPartOf = (referenceId: unknown, relationshipType: unknown = "part-of") => ({ relationshipType, referenceId });
  const about = {
    referenceRecordId: made,
    typeKey: " SET ",
    key: " Neo Genesis ",
    name: " Neo Genesis ",
    description: words,
    attributes: { " Code ": "N1", released: "2000-12-16", cards: 111, first: true },
    relationships: [isPartOf("ref_b"), isPartOf("ref_a", " Part-Of"), isPartOf("ref_c", "follows")],
  };
  const [create, revise] = [
    ["POST", "/reference-records"],
    ["PUT", `/reference-records/${made}`],
  ] as const;
  await change("revised before it is there", 400, revise, about);
  await change("created", 201, create, about);
  await change("created again", 400, create, about);
  await change("created again at the other host", 400, create, about, { door: "back" });
  for (const [name, referenceRecordId] of ids(made, field.active))
    await change(`an id that is ${name}`, 400, create, { ...about, referenceRecordId });
  await change("a path of another kind", 400, ["PUT", `/reference-records/${referenceType.active}`], about);

  let n = 810;
  const another = (own: Readonly<Record<string, unknown>>) => ({
    ...about,
    referenceRecordId: id("ref", (n += 1)),
    key: `another ${n}`,
    ...own,
  });
  for (const [status, own] of [
    [201, { attributes: undefined }],
    [201, { attributes: null }],
    [201, { attributes: ["code"] }],
    [201, { attributes: "code" }],
    [
      201,
      { attributes: { b: { z: 1, a: [null, { y: [], x: {} }] }, a: "\u{1f409}\u201c\u2028", "\u00e4": -2.5, Z: 1e21 } },
    ],
    [201, { attributes: { Code: 1, code: 2, " CODE": 3 } }],
    [201, { attributes: { "code ": 1, b: 0, code: 2 } }],
    [400, { attributes: { " ": 1 } }],
    [201, { relationships: undefined }],
    [201, { relationships: null }],
    [201, { relationships: { "0": isPartOf("ref_a") } }],
    [201, { relationships: [isPartOf("ref_10"), isPartOf("ref_9"), isPartOf("ref_\u00e4"), isPartOf("ref_Z")] }],
    [201, { relationships: [isPartOf(" ref_a"), isPartOf("ref_a"), { ...isPartOf(""), more: 1 }] }],
    [400, { relationships: [isPartOf("ref_a"), isPartOf("ref_b"), isPartOf("ref_a", "PART-OF ")] }],
    [400, { relationships: [isPartOf("ref_a", " ")] }],
    [400, { typeKey: " " }],
    [400, { key: " " }],
    [400, { name: undefined }],
    [201, { description: undefined, more: 1, typeKey: "no such type" }],
    // What is wrong first is told first.
    [400, { typeKey: "", key: "", name: "", attributes: { "": 1 }, relationships: [isPartOf("", "")] }],
    [400, { name: "", attributes: { "": 1 }, relationships: [isPartOf("a"), isPartOf("a")] }],
    [400, { attributes: { "": 1 }, relationships: [isPartOf("a"), isPartOf("a")] }],
    ...releaseDates.map(([status, date]) => [status, { attributes: { " Release-Date": date } }] as const),
    [400, { attributes: { "RELEASE-DATE": "2024-02-30", "release-date": "2024-01-26" } }],
    [400, { typeKey: "", key: "", name: "", attributes: { "": 1, "release-date": "TBA" } }],
    [201, { attributes: { "release-dates": "2024-02-30", released: "TBA" } }],
  ] as const)
    await change(`with ${JSON.stringify(own)}`, status, create, another(own));
  for (const written of ["1.0", "-0", "1.50E+2", "0.1000", "123456789012345678901", "1e-7"])
    await change(
      `with the number written ${written}`,
      201,
      create,
      JSON.stringify(another({ attributes: { deep: [{ number: 1 }] } })).replace('"number":1', `"number":${written}`),
    );
  await change("one key in two types", 201, create, another({ typeKey: "artist", key: "neo genesis" }));
  await change("revised", 200, revise, { ...about, attributes: {}, relationships: [], description: null });
  await change("revised at the other host", 200, revise, about, { door: "back" });
  for (const [status, date] of releaseDates)
    await change(`revised with the release date ${JSON.stringify(date)}`, status === 201 ? 200 : 400, revise, {
      ...about,
      attributes: { "release-date": date },
    });
  const undated = { ...about, attributes: { "release-date": "2024-02-30" } };
  await change("created again with no such day", 400, create, undated);
  await change(
    "one that is not there, with no such day",
    400,
    ["PUT", `/reference-records/${id("ref", 899)}`],
    undated,
  );
  await change(
    "one that is over, with no such day",
    400,
    ["PUT", `/reference-records/${referenceRecord.archived}`],
    undated,
  );
  const later = { typeKey: "artist", name: "Later" };
  await change("the old one published", 200, ["POST", `/reference-records/${referenceRecord.old}/publish`]);
  await change("the old one revised", 200, ["PUT", `/reference-records/${referenceRecord.old}`], {
    ...later,
    key: "old",
  });
  for (const [which, status] of [
    ["deprecated", 200],
    ["archived", 400],
  ] as const)
    await change(`revised when it is ${which}`, status, ["PUT", `/reference-records/${referenceRecord[which]}`], {
      ...later,
      key: which,
    });
  // What other names it goes by is no part of an answer about it.
  await change("one with other names", 200, ["POST", `/reference-records/${referenceRecord.active}/deprecate`]);
  await lives(change, "reference-records", made, "publish");
}
