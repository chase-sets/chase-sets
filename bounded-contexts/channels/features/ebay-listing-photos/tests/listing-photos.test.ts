import { createServer, request, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { RequestOptions, request as httpsRequest } from "node:https";
import { afterEach, describe, expect, it } from "vitest";
import type { EbayPost } from "../../ebay-connection/api/legacy-discovery";
import type { EbayGrant } from "../../ebay-connection/domain/configuration";
import { fetchPicture, readListingPhotos } from "../api/pictures";
import { parsePhotoCommand, pictureAddress, pictureSizes, pictureSource } from "../domain/listing-photos";

const address = (value: string) => pictureAddress(value)!;
const photo = "https://i.ebayimg.com/images/g/abcAAOSw/s-l500.jpg";

describe("the address of a photo on eBay", () => {
  it("is on eBay's own picture servers, over https and without anything else in it", () => {
    for (const value of [photo, "https://i.ebayimg.com/00/s/MTYwMFgx/z/abc/$_1.JPG?set_id=880000500F"])
      expect(pictureAddress(value)?.href).toBe(value);
    for (const value of [
      null,
      7,
      "",
      "not an address",
      "http://i.ebayimg.com/images/g/abc/s-l500.jpg",
      "https://i.ebayimg.com.example.com/a.jpg",
      "https://notebayimg.com/a.jpg",
      "https://example.com/i.ebayimg.com/a.jpg",
      "https://169.254.169.254/latest",
      "https://user:secret@i.ebayimg.com/a.jpg",
      "https://i.ebayimg.com:8443/a.jpg",
      "https://i.ebayimg.com/a.jpg#part",
      "https://i.ebayimg.com/a.jpg?next=https://example.com",
      "https://i.ebayimg.com/" + "a".repeat(2048),
    ])
      expect(pictureAddress(value), String(value)).toBeNull();
  });

  it("asks for the largest size first and then for the one eBay named", () => {
    const sizes = (value: string) => pictureSizes(address(value)).map(({ href }) => href);
    expect(sizes(photo)).toEqual(["https://i.ebayimg.com/images/g/abcAAOSw/s-l1600.jpg", photo]);
    expect(sizes("https://i.ebayimg.com/images/g/abc/s-l1600.png")).toHaveLength(1);
    expect(sizes("https://i.ebayimg.com/00/z/abc/$_1.JPG?set_id=88")).toEqual([
      "https://i.ebayimg.com/00/z/abc/$_57.JPG?set_id=88",
      "https://i.ebayimg.com/00/z/abc/$_1.JPG?set_id=88",
    ]);
    expect(sizes("https://i.ebayimg.com/other/form.jpg")).toEqual(["https://i.ebayimg.com/other/form.jpg"]);
  });

  it("names one picture the same in every size", () => {
    expect(pictureSource(address(photo))).toBe(pictureSource(address(photo.replace("s-l500", "s-l1600"))));
    expect(pictureSource(address(photo))).not.toBe(pictureSource(address(photo.replace("abcAAOSw", "other"))));
  });
});

describe("what a seller can ask for", () => {
  const card = { listingId: "110000000001", front: "lpho_1", back: "lpho_2" };
  const listingIds = Array.from({ length: 26 }, (_, index) => String(index + 1));
  it("brings photos for up to 25 cards and names the sides of up to 25", () => {
    const bring = { intent: "bring", listingIds: listingIds.slice(0, 25) };
    expect(parsePhotoCommand(bring)).toEqual(bring);
    expect(parsePhotoCommand({ intent: "confirm", cards: [card] })).toEqual({ intent: "confirm", cards: [card] });
  });
  it.each([
    [null],
    [[]],
    ["bring"],
    [{ intent: "publish" }],
    [{ intent: "bring" }],
    [{ intent: "bring", listingIds: [] }],
    [{ intent: "bring", listingIds }],
    [{ intent: "bring", listingIds: ["1", "1"] }],
    [{ intent: "bring", listingIds: [1] }],
    [{ intent: "bring", listingIds: ["1"], address: "https://example.com" }],
    [{ intent: "confirm", cards: [] }],
    [{ intent: "confirm", cards: [card, card] }],
    [{ intent: "confirm", cards: [{ ...card, back: card.front }] }],
    [{ intent: "confirm", cards: [{ ...card, publish: true }] }],
    [{ intent: "confirm", cards: [{ listingId: card.listingId, front: card.front }] }],
  ])("refuses %j", (value) => {
    expect(() => parsePhotoCommand(value)).toThrow(expect.objectContaining({ code: "invalid-selection" }));
  });
});

describe("the photos of a seller's listings", () => {
  const grant = { environment: "sandbox", accessToken: "synthetic" } as EbayGrant;
  const signal = new AbortController().signal;
  const answer = (listings: unknown, change: object = {}) => ({
    status: 200,
    body: { data: { sellerListingSearch: { activeListings: { __typename: "SellerListings", listings, ...change } } } },
  });
  const listing = (listingId: string, images: unknown) => ({
    listingId,
    listing: { __typename: "SingleSkuListing", sellerProduct: { images } },
  });
  const read = (response: Awaited<ReturnType<EbayPost>>, listingIds = ["1", "2"]) =>
    readListingPhotos(async () => response, grant, listingIds, signal);

  it("reads them in the order buyers see and asks only for these listings", async () => {
    const asked: unknown[] = [];
    const found = await readListingPhotos(
      async (_url, _token, body) => {
        asked.push(body);
        return answer([
          listing("1", [
            { ebayImageUrl: photo.replace("abc", "second"), order: 2 },
            { ebayImageUrl: photo.replace("abc", "first"), order: 1 },
            { ebayImageUrl: null, order: 3 },
            { ebayImageUrl: "https://seller.example.com/own.jpg", order: 4 },
          ]),
          listing("2", null),
        ]);
      },
      grant,
      ["1", "2", "3"],
      signal,
    );
    expect(found.get("1")!.map(({ href }) => href)).toEqual([
      photo.replace("abc", "first"),
      photo.replace("abc", "second"),
    ]);
    expect(found.get("2")).toEqual([]);
    expect(found.has("3")).toBe(false);
    expect(asked).toEqual([
      {
        query: expect.stringContaining("ebayImageUrl"),
        variables: {
          input: { filters: { listingIds: ["1", "2", "3"] }, pagination: { maxPageSize: 25, pageIndex: 0 } },
        },
      },
    ]);
  });

  it("takes no listings as none", async () => {
    expect(await read(answer(null))).toEqual(new Map());
  });

  it.each([
    ["a slow-down", { status: 429, body: null }, "incomplete"],
    ["a server error", { status: 503, body: null }, "incomplete"],
    ["a refusal", { status: 400, body: null }, "legacy-unreadable"],
    ["an error beside data", { status: 200, body: { errors: [{}], data: null } }, "legacy-unreadable"],
    ["another answer", answer([], { __typename: "Problem" }), "legacy-unreadable"],
    ["a listing nobody asked for", answer([listing("9", [])]), "legacy-unreadable"],
    ["photos in another shape", answer([listing("1", {})]), "legacy-unreadable"],
  ])("does not guess from %s", async (_name, response, code) => {
    await expect(read(response as Awaited<ReturnType<EbayPost>>)).rejects.toMatchObject({ code });
  });
});

describe("reading one photo", () => {
  const servers: Server[] = [];
  afterEach(() => servers.splice(0).forEach((server) => server.close()));
  const jpeg = { "content-type": "image/jpeg" };

  /** eBay's picture server on this machine, reached the way a checked public address would be. */
  async function pictures(answer: RequestListener, resolved = [{ address: "8.8.8.8", family: 4 }]) {
    const asked: string[] = [];
    const options: RequestOptions[] = [];
    const server = createServer((incoming, outgoing) => {
      asked.push(incoming.url!);
      answer(incoming, outgoing);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const viaLoopback = ((url: URL, own: RequestOptions, done: never) => {
      options.push(own);
      const { headers, signal } = own;
      return request({ host: "127.0.0.1", port, path: url.pathname + url.search, headers, signal }, done);
    }) as unknown as typeof httpsRequest;
    const read = (maximumBytes = 100, value = photo) =>
      fetchPicture(address(value), maximumBytes, {
        lookup: async () => resolved,
        request: viaLoopback,
        timeoutMs: 300,
      });
    return { asked, options, read };
  }

  it("takes the largest size, from the checked address and without a cookie or token", async () => {
    const p = await pictures((_incoming, outgoing) => outgoing.writeHead(200, jpeg).end("large"));
    expect(await p.read()).toEqual({ body: new Uint8Array(Buffer.from("large")), contentType: "image/jpeg" });
    expect(p.asked).toEqual(["/images/g/abcAAOSw/s-l1600.jpg"]);
    expect(p.options[0]).toMatchObject({ agent: false, servername: "i.ebayimg.com" });
    expect(Object.keys(p.options[0]!.headers!)).toEqual(["accept"]);
  });

  it("falls back to the size eBay named when the largest is missing or too large", async () => {
    for (const large of [404, 200]) {
      const p = await pictures((incoming, outgoing) =>
        incoming.url!.includes("s-l1600")
          ? outgoing.writeHead(large, jpeg).end("x".repeat(101))
          : outgoing.writeHead(200, jpeg).end("small"),
      );
      expect(await p.read()).toMatchObject({ body: new Uint8Array(Buffer.from("small")) });
      expect(p.asked).toHaveLength(2);
    }
  });

  it.each([
    ["gone", (outgoing) => outgoing.writeHead(404).end()],
    ["gone", (outgoing) => outgoing.writeHead(302, { location: "https://example.com/other.jpg" }).end()],
    ["too-large", (outgoing) => outgoing.writeHead(200, jpeg).end("x".repeat(101))],
    ["unreadable", (outgoing) => outgoing.writeHead(200, { "content-type": "text/html" }).end("<html>")],
    ["unreadable", (outgoing) => outgoing.writeHead(200, jpeg).end()],
    ["busy", (outgoing) => outgoing.writeHead(503).end()],
    ["busy", (outgoing) => outgoing.writeHead(429).end()],
    ["busy", (outgoing) => outgoing.destroy()],
    ["busy", () => {}],
  ] as readonly (readonly [string, (outgoing: Parameters<RequestListener>[1]) => unknown])[])(
    "says %s (%#)",
    async (expected, answer) => {
      const p = await pictures((_incoming, outgoing) => void answer(outgoing));
      expect(await p.read()).toBe(expected);
    },
  );

  it("connects to no address that is not public", async () => {
    for (const internal of ["10.0.0.1", "127.0.0.1", "169.254.169.254"]) {
      const p = await pictures(
        (_incoming, outgoing) => outgoing.end("secret"),
        [
          { address: "8.8.8.8", family: 4 },
          { address: internal, family: 4 },
        ],
      );
      expect(await p.read()).toBe("unreadable");
      expect(p.asked).toEqual([]);
    }
  });
});
