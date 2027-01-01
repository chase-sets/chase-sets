import { describe, expect, it } from "vitest";

import { numberedPolicyBlocks, parsePolicyMarkup, policyMarkupErrors, policyPlainText } from "./policy-markup";

describe("policy markup", () => {
  it("reads paragraphs, lists and tables with their strong text and links", () => {
    expect(
      parsePolicyMarkup(
        "**Fees.** See the [fee schedule](https://chasesets.com/sales-fees).\n\n- one\n- [two](https://stripe.com/legal)\n\n| Kind | Time |\n| --- | --- |\n| Orders | 7 years |",
      ),
    ).toEqual([
      {
        type: "paragraph",
        content: [
          { text: "Fees.", strong: true },
          { text: " See the " },
          { text: "fee schedule", href: "/sales-fees" },
          { text: "." },
        ],
      },
      { type: "list", items: [[{ text: "one" }], [{ text: "two", href: "https://stripe.com/legal" }]] },
      {
        type: "table",
        head: [[{ text: "Kind" }], [{ text: "Time" }]],
        rows: [[[{ text: "Orders" }], [{ text: "7 years" }]]],
      },
    ]);
  });

  it("numbers only the paragraphs, from the section's place in the document", () => {
    const blocks = numberedPolicyBlocks("**First.** Text:\n\n- an item\n\n**Second.** Text.", 9);
    expect(blocks.map(({ type, number }) => [type, number])).toEqual([
      ["paragraph", "10.1"],
      ["list", undefined],
      ["paragraph", "10.2"],
    ]);
  });

  it("gives the reader's words without the marks", () => {
    expect(policyPlainText("**WE PAY NO INTEREST.** [Ask us](https://chasesets.com/contact).\n\n- an item")).toBe(
      "WE PAY NO INTEREST. Ask us.\nan item",
    );
  });

  it("refuses markup that would be drawn wrongly", () => {
    expect(policyMarkupErrors("**Plain.** Text with a [link](https://chasesets.com/help).")).toEqual([]);
    for (const source of [
      "**Unpaired. Text.",
      "See [this](http://chasesets.com/help).",
      "See [this](javascript:alert).",
      "## Heading",
      "A line\nthat breaks.",
      "| A | B |\n| --- | --- |\n| only one |",
    ]) {
      expect(policyMarkupErrors(source), source).not.toEqual([]);
    }
  });
});
