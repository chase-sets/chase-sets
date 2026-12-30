import { id } from "./callers";

export type Row = Readonly<Record<string, unknown>>;

/** A word no log may hold. */
export const odd = "Rúnir";
export const words = `Glurak: “${odd}” 🐉 <b>&amp;</b> \\ "\t'`;
/** What only one account may see. No log holds it. */
export const ownWords = "parity-own-words";

/** Cards, by what is special about each. */
export const cards = {
  whole: 1,
  plain: 2,
  draft: 3,
  unnamed: 4,
  misshapen: 5,
  optional: 6,
  quoted: 7,
  twice: 8,
  accented: 9,
  beside: 10,
  awaiting: 11,
  slabbed: 12,
} as const;
export const card = (n: number) => id("cat", n);
export const item = (n: number) => id("inv", n);
/** A card that is raw in one of two conditions, or graded. */
export const whole = {
  canonicalDimensionOrder: [
    { dimensionId: "form" },
    { dimensionId: "condition" },
    { dimensionId: "gone" },
    { dimensionId: "grade" },
  ],
  dimensions: [
    {
      dimensionId: "condition",
      dimensionName: "Condition",
      required: true,
      appliesWhen: [{ dimensionId: "form", optionIds: ["raw"] }],
      allowedOptions: [
        { optionId: "nm", code: "NM", label: "Near Mint" },
        { optionId: "lp", code: "LP", label: "" },
      ],
    },
    {
      dimensionId: "form",
      dimensionName: "Form",
      required: true,
      appliesWhen: [],
      allowedOptions: [
        { optionId: "raw", code: "RAW", label: "Raw" },
        { optionId: "slab", label: "Graded" },
      ],
    },
    {
      dimensionId: "grade",
      dimensionName: "Grade",
      required: true,
      appliesWhen: [{ dimensionId: "form", optionIds: ["slab"] }],
      allowedOptions: [{ optionId: "ten", label: "10" }],
    },
  ],
} as const;
export const raw = [
  { dimensionId: "form", optionId: "raw" },
  { dimensionId: "condition", optionId: "nm" },
] as const;
/** The product stock of a card is of, raw and near mint where there is a choice. */
export const product = (n: number) =>
  n === cards.whole ? `${card(n)}::form:raw|condition:nm|gone:-|grade:-` : `${card(n)}::`;
