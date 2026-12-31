import type { IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import {
  pinnedRequestOptions,
  resolveOutboundDestinations,
  type OutboundDestinationLookup,
} from "@chase-sets/platform-runtime/outbound-destination";
import { listingSearchUrl, postEbayJson, type EbayPost } from "../../ebay-connection/api/legacy-discovery";
import { EbayAnswerStopped, kind, named } from "../../ebay-connection/api/provider-answers";
import type { EbayGrant } from "../../ebay-connection/domain/configuration";
import { maximumListingPhotos, maximumPhotoCards, pictureAddress, pictureSizes } from "../domain/listing-photos";

const photoFields = "sellerProduct { images { ebayImageUrl order } }";
// Checked against https://developer.ebay.com/develop/api/spec/listing.graphqls. A photo on the seller's own server
// has only an `externalImageUrl`, which is not asked for.
export const listingPhotosQuery = `query ChaseSetsListingPhotos($input: SellerActiveListingSearchInput) {
  sellerListingSearch {
    activeListings(searchInput: $input) {
      __typename
      ... on SellerListings {
        listings {
          listingId
          listing {
            __typename
            ... on SingleSkuListing { ${photoFields} }
            ... on VariationListing { ${photoFields} }
          }
        }
      }
    }
  }
}`;

/** The addresses of the photos of these listings, in the order buyers see them. A listing eBay does not show is absent. */
export async function readListingPhotos(
  post: EbayPost = postEbayJson,
  grant: EbayGrant,
  listingIds: readonly string[],
  signal: AbortSignal,
): Promise<ReadonlyMap<string, readonly URL[]>> {
  const input = { filters: { listingIds }, pagination: { maxPageSize: maximumPhotoCards, pageIndex: 0 } };
  const response = await post(
    listingSearchUrl(grant),
    grant.accessToken,
    { query: listingPhotosQuery, variables: { input } },
    signal,
  );
  if (response.status === 429 || response.status >= 500)
    throw new EbayAnswerStopped("incomplete", "status", String(response.status));
  if (response.status !== 200) throw unreadable("status", String(response.status));
  const body = record("body", response.body);
  if (Object.hasOwn(body, "errors")) throw unreadable("errors", "refused");
  const search = record("sellerListingSearch", record("data", body.data).sellerListingSearch);
  const answer = record("activeListings", search.activeListings);
  if (answer.__typename !== "SellerListings") throw unreadable("activeListings", named(answer.__typename));
  const found = new Map<string, readonly URL[]>();
  for (const entry of list("listings", answer.listings)) {
    const { listingId, listing } = record("listings", entry);
    if (typeof listingId !== "string" || !listingIds.includes(listingId))
      throw unreadable("listingId", "not asked for");
    const product = record("listing", listing).sellerProduct ?? null;
    const images = product === null ? [] : list("images", record("sellerProduct", product).images);
    const photos = images.slice(0, 2 * maximumListingPhotos).flatMap((image, index) => {
      const { ebayImageUrl, order } = record("images", image);
      const address = pictureAddress(ebayImageUrl);
      return address ? [{ address, order: typeof order === "number" ? order : index }] : [];
    });
    found.set(
      listingId,
      photos
        .sort((left, right) => left.order - right.order)
        .slice(0, maximumListingPhotos)
        .map(({ address }) => address),
    );
  }
  return found;
}

const unreadable = (part: string, found: string) => new EbayAnswerStopped("legacy-unreadable", part, found);
function record(part: string, value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw unreadable(part, kind(value));
  return value as Record<string, unknown>;
}
/** eBay leaves a list out where it has nothing to say. */
function list(part: string, value: unknown): readonly unknown[] {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) throw unreadable(part, kind(value));
  return value;
}

export type Picture = Readonly<{ body: Uint8Array; contentType: string }>;
/** `busy` can work later. The others say something about the picture itself. */
export type PictureAnswer = Picture | "gone" | "too-large" | "unreadable" | "busy";
type PictureRequest = typeof httpsRequest;

const pictureMs = 15_000;
const contentTypes: ReadonlySet<string> = new Set(["image/jpeg", "image/png", "image/webp"]);

/**
 * Reads one photo from eBay's picture servers, without a token or cookie. It connects only to a public address that
 * was checked first, follows no redirect and stops at the size limit.
 */
export async function fetchPicture(
  address: URL,
  maximumBytes: number,
  options: Readonly<{ lookup?: OutboundDestinationLookup; request?: PictureRequest; timeoutMs?: number }> = {},
): Promise<PictureAnswer> {
  let answer: PictureAnswer = "gone";
  // The largest size may not exist, or be more than an upload may have.
  for (const size of pictureSizes(address)) {
    answer = await read(size, maximumBytes, options).catch((): PictureAnswer => "busy");
    if (typeof answer === "object" || answer === "busy") return answer;
  }
  return answer;
}

async function read(
  url: URL,
  maximumBytes: number,
  options: NonNullable<Parameters<typeof fetchPicture>[2]>,
): Promise<PictureAnswer> {
  const signal = AbortSignal.timeout(options.timeoutMs ?? pictureMs);
  const destinations = await Promise.race([
    resolveOutboundDestinations(url, { lookup: options.lookup }),
    new Promise<never>((_resolve, reject) =>
      signal.addEventListener("abort", () => reject(new Error("picture_timeout")), { once: true }),
    ),
  ]);
  // Not every network the worker runs in can reach an IPv6 address.
  const destination = destinations.find(({ family }) => family === 4) ?? destinations[0];
  if (!destination) return "unreadable";
  return new Promise((resolve, reject) => {
    const client = (options.request ?? httpsRequest)(
      url,
      {
        ...pinnedRequestOptions(url, destination),
        signal,
        headers: { accept: "image/jpeg, image/png" },
      },
      (response) => {
        const status = response.statusCode ?? 500;
        if (status !== 200) {
          response.destroy();
          resolve(status >= 500 || status === 408 || status === 425 || status === 429 ? "busy" : "gone");
          return;
        }
        body(response, maximumBytes).then(resolve, reject);
      },
    );
    client.on("error", reject);
    client.end();
  });
}

async function body(response: IncomingMessage, maximumBytes: number): Promise<PictureAnswer> {
  const contentType = (response.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
  if (!contentTypes.has(contentType)) {
    response.destroy();
    return "unreadable";
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    // Leaving the loop closes the connection.
    if (size > maximumBytes) return "too-large";
    chunks.push(chunk);
  }
  return size ? { body: new Uint8Array(Buffer.concat(chunks)), contentType } : "unreadable";
}
