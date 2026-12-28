import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { ZERO_GLOBAL_POSITION } from "@chase-sets/event-core/storage";
import { createS3ObjectStorage, type ObjectStorage } from "@chase-sets/object-storage";
import { createId } from "@chase-sets/primitives/typed-ids";
import { hydrateStoredListingPhoto, initialMarketplaceListingState } from "../domain/domain";
import { ListingPhotosBusyError, ListingPhotosTooSlowError, type ListingPhotoImageWork } from "./listing-photo-line";
import { createMarketplaceListingRuntime } from "./runtime";

const context = {
  tenantId: createId("tnt"),
  audit: { performedByUserId: createId("usr"), forAccountId: createId("acc") },
};

/** Image work that stands still until the test lets one piece of it go. */
function heldImageWork() {
  const started: (() => void)[] = [];
  let running = 0;
  let mostRunning = 0;
  const imageWork: ListingPhotoImageWork = async (work) => {
    mostRunning = Math.max(mostRunning, ++running);
    try {
      await new Promise<void>((resolve) => started.push(resolve));
      return await work();
    } finally {
      running -= 1;
    }
  };
  return {
    imageWork,
    started,
    mostRunning: () => mostRunning,
    async letGo(count: number) {
      for (let done = 0; done < count; done++) {
        await vi.waitFor(() => expect(started.length).toBeGreaterThan(0));
        started.shift()!();
      }
    },
  };
}

/** A runtime with one listing for each seller, each with one stored photo. */
async function shop(sellers: number, imageWork?: ListingPhotoImageWork, listingPhotoStorage?: ObjectStorage) {
  const { eventStore } = createInMemoryEventStore();
  const body = new Uint8Array(
    await sharp({ create: { width: 40, height: 60, channels: 3, background: "white" } })
      .composite([{ input: { create: { width: 20, height: 30, channels: 3, background: "navy" } } }])
      .png()
      .toBuffer(),
  );
  const listings = Array.from({ length: sellers }, () => ({ accountId: createId("acc"), listingId: createId("lst") }));
  const photo = hydrateStoredListingPhoto({
    photoId: createId("lpho"),
    sortOrder: 0,
    uploadedAt: "2026-12-01T00:00:00.000Z",
    assetSet: {
      kind: "listing-photo",
      sourceHash: createHash("sha256").update(body).digest("hex"),
      source: {
        role: "source",
        width: 40,
        height: 60,
        density: null,
        mediaType: "image/webp",
        storageKey: "synthetic/source.webp",
        publicUrl: "https://synthetic.invalid/source.webp",
        byteSize: body.length,
        generatedAt: "2026-12-01T00:00:00.000Z",
      },
      variants: [],
    },
  });
  const {
    publicationScope: _publicationScope,
    nativeVisibility: _nativeVisibility,
    nativeFeeState: _nativeFeeState,
    ...historicalListingState
  } = initialMarketplaceListingState;
  for (const listing of listings) {
    await eventStore.appendToStream({
      streamId: `marketplace.listing-${listing.listingId}`,
      expectedVersion: "no_stream",
      context,
      events: [
        {
          eventType: "marketplace.listing.created",
          payload: { ...historicalListingState, ...listing, evidence: [photo] },
        },
      ],
    });
  }
  const append = vi.spyOn(eventStore, "appendToStream");
  const storage = {
    getObject: vi.fn(async () => ({ body, contentType: "image/webp" })),
    putObject: vi.fn(async ({ key }: { key: string }) => ({ key, publicUrl: `https://synthetic.invalid/${key}` })),
    deleteObjects: vi.fn(async (_keys: readonly string[]) => {}),
  };
  const services = createMarketplaceListingRuntime({
    db: { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) } as never,
    eventStore,
    commercialTermsResolver: { resolveListingTerms: vi.fn() } as never,
    checkpointStore: { loadCheckpoint: async () => ZERO_GLOBAL_POSITION, saveCheckpoint: async () => {} },
    listingPhotoStorage: listingPhotoStorage ?? (storage as never),
    ...(imageWork ? { listingPhotoImageWork: imageWork } : {}),
  });
  const upload = { body, contentType: "image/png", originalFilename: "front.png", altText: null };
  return {
    append,
    body,
    storage,
    photoId: photo.photoId,
    add: (seller: number, photos = 1, signal?: AbortSignal) =>
      services.addListingPhotos(
        { ...listings[seller]!, listingPhotoUploads: Array.from({ length: photos }, () => upload), signal },
        context,
      ),
    replace: (seller: number, signal?: AbortSignal) =>
      services.replaceListingPhoto({ ...listings[seller]!, replacedPhotoId: photo.photoId, upload, signal }, context),
    download: (seller: number) => services.getListingPhotoJpeg({ ...listings[seller]!, photoId: photo.photoId }),
  };
}

const settled = (promise: Promise<unknown>) =>
  promise.then(
    () => "done",
    (error: unknown) => error,
  );

/** The time limits given out, in order, each passing only when the test says so. */
function heldLimits() {
  const limits: { ms: number; pass: () => void }[] = [];
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const limit = new AbortController();
    limits.push({ ms, pass: () => limit.abort() });
    return limit.signal;
  });
  return limits;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("listing photo line", () => {
  it("works on one photo at a time across uploads, replacements and downloads", async () => {
    const held = heldImageWork();
    const { add, replace, download } = await shop(3, held.imageWork);

    const all = Promise.all([add(0, 2), replace(1), download(2)]);
    await held.letGo(4);
    await all;

    expect(held.mostRunning()).toBe(1);
  });

  it("takes turns by photo, so one photo does not wait for all of a large upload", async () => {
    const held = heldImageWork();
    const { add } = await shop(2, held.imageWork);
    const order: string[] = [];

    const large = add(0, 6).then(() => order.push("large"));
    await vi.waitFor(() => expect(held.started).toHaveLength(1));
    const small = add(1).then(() => order.push("small"));
    await held.letGo(2);
    await small;
    expect(order).toEqual(["small"]);

    await held.letGo(5);
    await large;
    expect(order).toEqual(["small", "large"]);
  });

  it("refuses a fourth upload at once, storing and recording nothing, and takes it once there is room", async () => {
    const held = heldImageWork();
    const { add, storage, append } = await shop(4, held.imageWork);

    const accepted = [add(0), add(1), add(2)];
    await vi.waitFor(() => expect(held.started).toHaveLength(1));
    expect(await settled(add(3))).toBeInstanceOf(ListingPhotosBusyError);
    expect(storage.putObject).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();

    await held.letGo(3);
    await Promise.all(accepted);
    const later = add(3);
    await held.letGo(1);
    expect(await settled(later)).toBe("done");
  });

  it("counts all photos of one upload as one place", async () => {
    const held = heldImageWork();
    const { add } = await shop(2, held.imageWork);

    const uploads = [add(0, 20), add(1)];
    await held.letGo(21);

    await expect(Promise.all(uploads)).resolves.toHaveLength(2);
  });

  it("keeps a place for others when one account sends many uploads", async () => {
    const held = heldImageWork();
    const { add } = await shop(2, held.imageWork);

    const own = [add(0), add(0)];
    await vi.waitFor(() => expect(held.started).toHaveLength(1));
    expect(await settled(add(0))).toBeInstanceOf(ListingPhotosBusyError);
    const other = add(1);
    await held.letGo(3);

    expect(await settled(other)).toBe("done");
    // Both of its own were taken; the second to be recorded meets the first one's change to the same listing.
    await Promise.allSettled(own);
  });

  it("gives the place and the turn back when a photo cannot be read", async () => {
    const { add, replace } = await shop(1, async () => {
      throw new Error("Synthetic image failure");
    });
    for (let attempt = 0; attempt < 5; attempt++) {
      expect(await settled(attempt % 2 ? add(0) : replace(0))).toMatchObject({ message: "Synthetic image failure" });
    }
  });

  it("gives the place and the turn back when storage never answers a read or a write", async () => {
    let answers = false;
    let file = new Uint8Array();
    let unanswered = 0;
    const server = createServer((request, response) => {
      if (!answers) return void (unanswered += 1);
      request.resume().on("end", () => response.end(request.method === "GET" ? file : undefined));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { add, replace, download, body } = await shop(
        1,
        undefined,
        createS3ObjectStorage({
          bucket: "synthetic",
          region: "synthetic-region-1",
          endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
          publicBaseUrl: "https://synthetic.invalid",
          accessKeyId: "SYNTHETIC_ACCESS_KEY",
          secretAccessKey: "synthetic-secret",
          forcePathStyle: true,
          callTimeoutMs: 300,
        }),
      );
      file = body;

      // More of each than one account has places for, so a place that was kept would refuse the next.
      for (let attempt = 0; attempt < 3; attempt++) {
        expect(await settled(attempt % 2 ? add(0) : replace(0))).toMatchObject({ name: "AbortError" });
      }
      for (let attempt = 0; attempt < 6; attempt++) {
        expect(await settled(download(0))).toMatchObject({ name: "AbortError" });
      }
      expect(unanswered).toBeGreaterThanOrEqual(9);

      answers = true;
      expect(await settled(download(0))).toBe("done");
      expect(await settled(add(0))).toBe("done");
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("starts no further photo once an upload had its time, and removes the ones it stored", async () => {
    const limits = heldLimits();
    const held = heldImageWork();
    const { add, storage, append } = await shop(1, held.imageWork);
    const store = storage.putObject.getMockImplementation()!;
    let stored = () => {};
    storage.putObject.mockImplementationOnce(async (input) => {
      await new Promise<void>((resolve) => (stored = resolve));
      return store(input);
    });

    const upload = settled(add(0, 3));
    await held.letGo(1);
    await vi.waitFor(() => expect(storage.putObject).toHaveBeenCalled());
    // The limit passes while the first photo is being stored: that one is finished, not cut off.
    expect(limits.map(({ ms }) => ms)).toEqual([40_000]);
    limits[0]!.pass();
    expect(storage.deleteObjects).not.toHaveBeenCalled();
    stored();

    expect(await upload).toBeInstanceOf(ListingPhotosTooSlowError);
    expect(held.started).toHaveLength(0);
    const keys = storage.putObject.mock.calls.map(([{ key }]) => key);
    expect(keys.length).toBeGreaterThan(1);
    expect(storage.deleteObjects.mock.calls).toEqual([[expect.arrayContaining(keys)]]);
    expect(storage.deleteObjects.mock.calls[0]![0]).toHaveLength(keys.length);
    expect(append).not.toHaveBeenCalled();
  });

  it("counts the wait for the first turn, and gives the place back without waiting for it", async () => {
    const limits = heldLimits();
    const held = heldImageWork();
    const { add, replace, storage } = await shop(4, held.imageWork);

    const first = add(0);
    await vi.waitFor(() => expect(held.started).toHaveLength(1));
    const waiting = [settled(add(1, 2)), settled(replace(2))];
    await vi.waitFor(() => expect(limits).toHaveLength(3));
    limits[1]!.pass();
    limits[2]!.pass();
    expect(await Promise.all(waiting)).toEqual([
      expect.any(ListingPhotosTooSlowError),
      expect.any(ListingPhotosTooSlowError),
    ]);
    expect(storage.putObject).not.toHaveBeenCalled();

    // Both places are free again, and the turns that were given up pass without any work.
    const later = add(3);
    await held.letGo(4);
    expect(await settled(first)).toBe("done");
    expect(await settled(later)).toBe("done");
    expect(new Set(storage.putObject.mock.calls.map(([{ key }]) => key.split("/").slice(0, -1).join("/"))).size).toBe(
      2,
    );
  });

  it("stops at the next photo when nobody waits for the answer any more", async () => {
    const held = heldImageWork();
    const { add, replace, storage, append } = await shop(1, held.imageWork);
    const visitor = new AbortController();

    const upload = settled(add(0, 3, visitor.signal));
    await held.letGo(1);
    await vi.waitFor(() => expect(held.started).toHaveLength(1));
    visitor.abort();
    expect(await upload).toBeInstanceOf(ListingPhotosTooSlowError);
    expect(storage.deleteObjects).toHaveBeenCalledTimes(1);
    expect(await settled(replace(0, visitor.signal))).toBeInstanceOf(ListingPhotosTooSlowError);
    expect(append).not.toHaveBeenCalled();
    await held.letGo(1);
  });

  it("removes the photos stored before one that cannot be stored", async () => {
    const { add, storage } = await shop(1);
    const store = storage.putObject.getMockImplementation()!;
    let photo = "";
    storage.putObject.mockImplementation(async (input) => {
      const folder = input.key.split("/").slice(0, -1).join("/");
      photo ||= folder;
      if (folder !== photo) throw new Error("Synthetic storage failure");
      return store(input);
    });

    expect(await settled(add(0, 2))).toMatchObject({ message: "Synthetic storage failure" });
    const removed = storage.deleteObjects.mock.calls.flatMap(([keys]) => keys);
    expect(removed.length).toBeGreaterThan(1);
    expect(removed.every((key) => key.startsWith(`${photo}/`))).toBe(true);
  });

  it("bounds waiting downloads apart from uploads and reads no file for a refused one", async () => {
    const held = heldImageWork();
    const { add, download, storage } = await shop(4, held.imageWork);

    const downloads = [0, 1, 2].flatMap((seller) =>
      Array.from({ length: seller === 2 ? 2 : 4 }, () => download(seller)),
    );
    await vi.waitFor(() => expect(held.started).toHaveLength(1));
    expect(await settled(download(3))).toBeInstanceOf(ListingPhotosBusyError);
    expect(storage.getObject).not.toHaveBeenCalled();
    const upload = add(3);
    await held.letGo(11);

    await expect(Promise.all(downloads)).resolves.toHaveLength(10);
    expect(await settled(upload)).toBe("done");
  });
});
