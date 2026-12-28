import { gunzipSync, inflateRawSync } from "node:zlib";
import { usableLabel, usableListingId } from "./listing-labels";

// The file of eBay's LMS_REVISE_FIXED_PRICE_ITEM feed and the file it answers with. The format is described at
// https://developer.ebay.com/api-docs/sell/static/feed/lms-feeds-working-with-lms.html and each request at
// https://developer.ebay.com/devzone/xml/docs/reference/ebay/ReviseFixedPriceItem.html

/** The version of eBay's schema the file is written against, the one in eBay's own example. */
export const feedSchemaVersion = "1235";

/**
 * One request per listing with nothing but its number and its label. eBay leaves everything a request does not name
 * as it is. The message ID only returns with the answer, which does not always name the listing.
 */
export function labelFile(labels: readonly Readonly<{ listingId: string; label: string }>[]): string {
  const requests = labels.map(({ listingId, label }) => {
    if (!usableListingId(listingId) || !usableLabel(label))
      throw new Error("A label file needs a listing and a label.");
    return `  <ReviseFixedPriceItemRequest xmlns="urn:ebay:apis:eBLBaseComponents">
    <ErrorLanguage>en_US</ErrorLanguage>
    <WarningLevel>High</WarningLevel>
    <Version>${feedSchemaVersion}</Version>
    <MessageID>${listingId}</MessageID>
    <Item>
      <ItemID>${listingId}</ItemID>
      <SKU>${label}</SKU>
    </Item>
  </ReviseFixedPriceItemRequest>
`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<BulkDataExchangeRequests>\n${requests.join("")}</BulkDataExchangeRequests>\n`;
}

const maximumResultBytes = 8 * 1024 * 1024;

export class UnreadableResult extends Error {}
const unreadable = (): never => {
  throw new UnreadableResult("eBay's result file cannot be read.");
};

/** eBay sends the file as it is, gzipped or zipped. */
function unpack(bytes: Buffer): string {
  const options = { maxOutputLength: maximumResultBytes };
  let content = bytes;
  if (bytes.readUInt16BE(0) === 0x1f8b) content = gunzipSync(bytes, options);
  else if (bytes.readUInt32LE(0) === 0x04034b50) {
    // The sizes stand in the directory at the end; the header in front of the file may leave them out.
    const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    const entry = end < 0 ? unreadable() : bytes.readUInt32LE(end + 16);
    if (bytes.readUInt16LE(end + 10) !== 1 || bytes.readUInt32LE(entry) !== 0x02014b50) unreadable();
    const method = bytes.readUInt16LE(entry + 10);
    const size = bytes.readUInt32LE(entry + 20);
    const header = bytes.readUInt32LE(entry + 42);
    const start = header + 30 + bytes.readUInt16LE(header + 26) + bytes.readUInt16LE(header + 28);
    const packed = bytes.subarray(start, start + size);
    content = method === 8 ? inflateRawSync(packed, options) : method === 0 ? packed : unreadable();
  }
  if (content.length > maximumResultBytes) unreadable();
  return new TextDecoder("utf-8", { fatal: true }).decode(content);
}

type Element = { name: string; text: string; children: Element[] };

const entities: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
function decode(text: string) {
  return text.replace(/&(?:#(\d{1,7})|#x([0-9a-fA-F]{1,6})|([a-z]+));/gu, (whole, decimal, hex, name) => {
    if (name) return entities[name] ?? whole;
    const code = decimal ? Number(decimal) : Number.parseInt(hex, 16);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "";
  });
}

/** Elements and their text. A document type, which could declare entities, is not read. */
function parseXml(source: string): Element {
  const root: Element = { name: "", text: "", children: [] };
  const open = [root];
  const parts =
    /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<(\/?)([A-Za-z_][\w.:-]*)((?:\s[^<>]*?)?)(\/?)>|([^<]+)|</gu;
  for (const [whole, cdata, closing, name, , empty, text] of source.matchAll(parts)) {
    const current = open.at(-1)!;
    if (cdata !== undefined) current.text += cdata;
    else if (text !== undefined) current.text += decode(text);
    else if (name === undefined) {
      if (whole === "<") unreadable();
    } else if (closing) {
      if (open.length === 1 || current.name !== local(name)) unreadable();
      open.pop();
    } else {
      const element: Element = { name: local(name), text: "", children: [] };
      current.children.push(element);
      if (!empty) open.push(element);
      if (open.length > 64) unreadable();
    }
  }
  if (open.length !== 1 || root.children.length !== 1) unreadable();
  return root.children[0]!;
}
const local = (name: string) => name.slice(name.indexOf(":") + 1);
const child = (element: Element, name: string) =>
  element.children.find((candidate) => candidate.name === name)?.text.trim() || null;

/** eBay's words for the seller, without the markup they can carry. PostgreSQL refuses half a character in JSON. */
function plainWords(text: string | null) {
  const words =
    text &&
    decode(text)
      .replace(/<[^>]*>/gu, " ")
      .replace(/[\s\u0000-\u001f\u007f]+/gu, " ")
      .trim();
  return words ? words.slice(0, 300).replace(/\p{Cs}/gu, "") : null;
}

export type LabelAnswer = Readonly<{ accepted: true } | { accepted: false; message: string | null }>;

/** eBay's answer for each of these listings. One it does not clearly answer for is left out. */
export function labelAnswers(file: Buffer, listingIds: readonly string[]): ReadonlyMap<string, LabelAnswer> {
  let root: Element;
  try {
    root = parseXml(unpack(file));
  } catch {
    throw new UnreadableResult("eBay's result file cannot be read.");
  }
  const name = "ReviseFixedPriceItemResponse";
  const responses = root.name === name ? [root] : root.children.filter((element) => element.name === name);
  const answers = new Map<string, LabelAnswer>();
  const unclear = new Set<string>();
  for (const response of responses) {
    const named = new Set([child(response, "CorrelationID"), child(response, "ItemID")].flatMap((id) => id ?? []));
    // The only answer to the only request needs no name.
    const listingId = named.size
      ? [...named][0]!
      : listingIds.length === 1 && responses.length === 1
        ? listingIds[0]!
        : "";
    if (named.size > 1 || !listingIds.includes(listingId) || answers.has(listingId)) {
      for (const id of named) unclear.add(id);
      continue;
    }
    const outcome = child(response, "Ack");
    if (outcome === "Success" || outcome === "Warning") answers.set(listingId, { accepted: true });
    else if (outcome === "Failure") {
      const errors = response.children.filter((element) => element.name === "Errors");
      const error = errors.find((element) => child(element, "SeverityCode") === "Error") ?? errors[0];
      answers.set(listingId, {
        accepted: false,
        message: error ? plainWords(child(error, "LongMessage") ?? child(error, "ShortMessage")) : null,
      });
    }
  }
  for (const listingId of unclear) answers.delete(listingId);
  return answers;
}
