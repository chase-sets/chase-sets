import { deflateRawSync, gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { labelAnswers, labelFile, UnreadableResult } from "../domain/feed-file";

const response = (parts: string) =>
  '<ReviseFixedPriceItemResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Timestamp>2026-12-28T00:00:00.000Z</Timestamp>' +
  parts +
  "</ReviseFixedPriceItemResponse>";
const result = (...responses: string[]) =>
  Buffer.from(
    '<?xml version="1.0" encoding="UTF-8"?>\n<BulkDataExchangeResponses xmlns="urn:ebay:apis:eBLBaseComponents">' +
      responses.join("\n") +
      "</BulkDataExchangeResponses>",
  );
const saved = (id: string) =>
  response("<Ack>Success</Ack><CorrelationID>" + id + "</CorrelationID><ItemID>" + id + "</ItemID>");
const refused = (id: string, errors: string) =>
  response("<Ack>Failure</Ack><CorrelationID>" + id + "</CorrelationID>" + errors);
const error = (severity: string, words: string) =>
  "<Errors><ShortMessage>Short.</ShortMessage><LongMessage>" +
  words +
  "</LongMessage><ErrorCode>21916</ErrorCode><SeverityCode>" +
  severity +
  "</SeverityCode></Errors>";

/** A zip with one file, whose own header leaves the sizes to the directory at the end. */
function zip(content: Buffer) {
  const packed = deflateRawSync(content);
  const name = Buffer.from("result.xml");
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(8, 6);
  header.writeUInt16LE(8, 8);
  header.writeUInt16LE(name.length, 26);
  const entry = Buffer.alloc(46);
  entry.writeUInt32LE(0x02014b50, 0);
  entry.writeUInt16LE(8, 10);
  entry.writeUInt32LE(packed.length, 20);
  entry.writeUInt32LE(content.length, 24);
  entry.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(entry.length + name.length, 12);
  end.writeUInt32LE(header.length + name.length + packed.length, 16);
  return Buffer.concat([header, name, packed, entry, name, end]);
}

describe("the file eBay gets", () => {
  it("names each listing and its label, and nothing else about it", () => {
    expect(
      labelFile([
        { listingId: "110123456789", label: "itm01HALPHA" },
        { listingId: "110987654321", label: "itm01HBETA" },
      ]),
    ).toBe(`<?xml version="1.0" encoding="UTF-8"?>
<BulkDataExchangeRequests>
  <ReviseFixedPriceItemRequest xmlns="urn:ebay:apis:eBLBaseComponents">
    <ErrorLanguage>en_US</ErrorLanguage>
    <WarningLevel>High</WarningLevel>
    <Version>1235</Version>
    <MessageID>110123456789</MessageID>
    <Item>
      <ItemID>110123456789</ItemID>
      <SKU>itm01HALPHA</SKU>
    </Item>
  </ReviseFixedPriceItemRequest>
  <ReviseFixedPriceItemRequest xmlns="urn:ebay:apis:eBLBaseComponents">
    <ErrorLanguage>en_US</ErrorLanguage>
    <WarningLevel>High</WarningLevel>
    <Version>1235</Version>
    <MessageID>110987654321</MessageID>
    <Item>
      <ItemID>110987654321</ItemID>
      <SKU>itm01HBETA</SKU>
    </Item>
  </ReviseFixedPriceItemRequest>
</BulkDataExchangeRequests>
`);
  });

  it("is not written with anything that could add to the request", () => {
    const listingId = "110123456789";
    for (const label of ["", "a b", "a<b", "a&amp;b", "</SKU><StartPrice>1</StartPrice><SKU>", "a".repeat(51)])
      expect(() => labelFile([{ listingId, label }]), label).toThrow();
    for (const id of ["", "12a", "1".repeat(20), "1</ItemID>"])
      expect(() => labelFile([{ listingId: id, label: "itm1" }]), id).toThrow();
  });
});

describe("the file eBay answers with", () => {
  it("says which labels eBay saved and why it refused the others", () => {
    const file = result(
      saved("1"),
      response("<Ack>Warning</Ack><CorrelationID>2</CorrelationID>" + error("Warning", "Add a photo.")),
      refused(
        "3",
        error("Warning", "Not this one.") + error("Error", "You can&apos;t revise &lt;b&gt;ended&lt;/b&gt; listings."),
      ),
      refused("4", ""),
    );
    const expected = [
      ["1", { accepted: true }],
      ["2", { accepted: true }],
      ["3", { accepted: false, message: "You can't revise ended listings." }],
      ["4", { accepted: false, message: null }],
    ];
    for (const bytes of [file, gzipSync(file), zip(file)])
      expect([...labelAnswers(bytes, ["1", "2", "3", "4", "5"])]).toEqual(expected);
  });

  it("ends a long message with a whole character", () => {
    const message = (words: string) => {
      const answer = labelAnswers(result(refused("1", error("Error", words))), ["1"]).get("1");
      return answer && !answer.accepted ? answer.message : undefined;
    };
    const card = "\u{1f0cf}";
    expect(message("a".repeat(298) + card + "b")).toBe("a".repeat(298) + card);
    expect(message("a".repeat(299) + card + "b")).toBe("a".repeat(299));
    expect(message("a".repeat(299) + "&#x1f0cf;b")).toBe("a".repeat(299));
    expect(message(card.repeat(200))).toBe(card.repeat(150));
    expect(message("a".repeat(301))).toBe("a".repeat(300));
  });

  it("leaves out what it does not clearly answer", () => {
    const answers = (file: Buffer, ...ids: string[]) => [...labelAnswers(file, ids).keys()];
    expect(answers(result(saved("9")), "1")).toEqual([]);
    // Two answers for one listing, and one that names two listings.
    expect(answers(result(saved("1"), saved("1"), saved("2")), "1", "2")).toEqual(["2"]);
    const both = response("<Ack>Success</Ack><CorrelationID>1</CorrelationID><ItemID>2</ItemID>");
    expect(answers(result(both, saved("3")), "1", "2", "3")).toEqual(["3"]);
    expect(answers(result(response("<Ack>PartialFailure</Ack><CorrelationID>1</CorrelationID>")), "1")).toEqual([]);
    // Without a name, only the one answer to the one request is certain.
    const unnamed = response("<Ack>Success</Ack>");
    expect(answers(result(unnamed), "1")).toEqual(["1"]);
    expect(answers(result(unnamed), "1", "2")).toEqual([]);
    expect(answers(result(), "1")).toEqual([]);
  });

  it("refuses a file it cannot read", () => {
    const listing = result(saved("1"));
    for (const [name, file] of Object.entries({
      empty: Buffer.alloc(0),
      words: Buffer.from("Service unavailable"),
      cut: listing.subarray(0, listing.length - 40),
      "a cut gzip": gzipSync(listing).subarray(0, 40),
      "a cut zip": zip(listing).subarray(0, 60),
      crossed: Buffer.from("<a><b></a></b>"),
      "a document type": Buffer.from('<!DOCTYPE a [<!ENTITY x "y">]>' + listing.toString()),
      "text that is not UTF-8": Buffer.concat([Buffer.from("<a>"), Buffer.from([0xff]), Buffer.from("</a>")]),
      "far more than eBay would send": gzipSync(Buffer.alloc(9 * 1024 * 1024, 0x20)),
    }))
      expect(() => labelAnswers(file, ["1"]), name).toThrow(UnreadableResult);
  });
});
