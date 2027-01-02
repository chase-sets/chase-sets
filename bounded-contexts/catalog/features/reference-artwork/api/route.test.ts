import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Hono } from "hono";
import sharp from "sharp";
import { beforeAll, describe, expect, it } from "vitest";
import type { ResolvedActor } from "@chase-sets/auth-context";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { errorHandler } from "@chase-sets/platform-runtime/error-handler";
import type { CatalogAuthoringEnv } from "../../../support/authoring-support/api";
import { catalogApiPermissionMiddleware } from "../../../support/request-support/permission-middleware";
import type { CatalogAssetStoragePutInput } from "../../source-observations/api/asset-storage";
import { prepareReferencePicture } from "./artwork-picture";
import { createReferenceArtworkMcpHandlers } from "./mcp";
import { referenceArtworkRoutes } from "./route";
import { createReferenceArtworkRuntime } from "./runtime";

const RECORD = "ref_01JZ0000000000000000000001";
const LOGO = "https://images.scrydex.com/pokemon/sv8-logo/logo";
const SYMBOL = "https://images.scrydex.com/magicthegathering/MH3-symbol/symbol";
const context = {
  tenantId: "tnt_test",
  audit: { performedByUserId: "usr_test", forAccountId: "acc_test" },
} as unknown as EventStoreContext;

/** A black mark in the middle of an empty picture of 120 x 80. */
let logo: Uint8Array<ArrayBuffer>;
const symbol = new TextEncoder().encode(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 12"><rect width="24" height="12" fill="#123"/></svg>',
);

beforeAll(async () => {
  const mark = await sharp({ create: { width: 60, height: 20, channels: 4, background: "#000" } })
    .png()
    .toBuffer();
  logo = new Uint8Array(
    await sharp({ create: { width: 120, height: 80, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
      .composite([{ input: mark, left: 30, top: 30 }])
      .png()
      .toBuffer(),
  );
});

type Kept = Readonly<{ url: string; sourceHash: string }>;
/** What the route answers; a refusal has neither. The tests that read it expect a saved one. */
type Answer = Readonly<{ version: number; snapshot: Readonly<{ logo: Kept; symbol: Kept }> }>;
type Answers = Readonly<Record<string, () => Response | Promise<Response>>>;

function answer(body: BodyInit, contentType = "image/png", init: ResponseInit = {}) {
  return () => new Response(body, { ...init, headers: { "Content-Type": contentType, ...init.headers } });
}

async function catalog(
  answers: Answers,
  options: Readonly<{ permissions?: readonly string[]; record?: boolean }> = {},
) {
  const { eventStore } = createInMemoryEventStore();
  if (options.record !== false)
    await eventStore.appendToStream({
      streamId: `catalog.reference-record-${RECORD}`,
      expectedVersion: "no_stream",
      context,
      events: [{ eventType: "catalog.reference-record.created", payload: { referenceRecordId: RECORD } }],
    });
  const stored: CatalogAssetStoragePutInput[] = [];
  const asked: string[] = [];
  const services = createReferenceArtworkRuntime(
    {
      eventStore,
      assetStorage: {
        putObject: async (input) => {
          stored.push(input);
          return { key: input.key, publicUrl: `https://assets.example/${input.key}` };
        },
        getObject: async () => null,
      },
    },
    {
      fetcher: async (url, init) => {
        asked.push(String(url));
        const found = answers[String(url)];
        if (!found) throw new TypeError("fetch failed");
        const response = await found();
        // As `fetch` does: only "manual" hands a redirect on.
        if (response.status >= 300 && response.status < 400 && init?.redirect !== "manual")
          throw new TypeError("fetch failed");
        return response;
      },
    },
  );
  const app = new Hono<CatalogAuthoringEnv>();
  app.onError(errorHandler);
  app.use("*", async (c, next) => {
    c.set("actor", { permissions: options.permissions ?? ["catalog.manage"] });
    c.set("context", context);
    await next();
  });
  app.use("*", catalogApiPermissionMiddleware);
  app.route("/", referenceArtworkRoutes(services));
  const put = async (body: unknown, id = RECORD) => {
    const response = await app.request(`/reference-records/${id}/artwork`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as Answer };
  };
  const events = async () =>
    (await eventStore.readStream({ streamId: `catalog.reference-artwork-${RECORD}` })).map(
      ({ eventType, payload }) => ({
        eventType,
        payload,
      }),
    );
  return { put, events, stored, asked, services };
}

describe("setting the artwork of a Reference Record", () => {
  it("keeps a trimmed copy of each picture and answers with what the record has now", async () => {
    const { put, events, stored } = await catalog({ [LOGO]: answer(logo), [SYMBOL]: answer(symbol, "image/svg+xml") });

    const set = await put({ logo: LOGO, symbol: SYMBOL });

    expect(set.status).toBe(200);
    expect(set.body).toMatchObject({ id: RECORD, version: 1 });
    expect(set.body.snapshot.logo).toMatchObject({ width: 60, height: 20, sourceUrl: LOGO });
    expect(set.body.snapshot.symbol).toMatchObject({ width: 256, height: 128, sourceUrl: SYMBOL });
    expect(set.body.snapshot.logo.sourceHash).toMatch(/^[0-9a-f]{64}$/);
    expect(set.body.snapshot.logo.url).toMatch(
      new RegExp(
        `^https://assets\\.example/catalog/reference-artwork/${RECORD}/logo-[0-9a-f]{12}-[0-9a-f]{12}\\.webp$`,
      ),
    );
    expect(await events()).toEqual([
      { eventType: "catalog.reference-artwork.set", payload: { referenceRecordId: RECORD, ...set.body.snapshot } },
    ]);
    expect(stored.map(({ contentType }) => contentType)).toEqual(["image/webp", "image/webp"]);
    expect(await sharp(stored[0]!.body).metadata()).toMatchObject({ format: "webp", width: 60, height: 20 });
  });

  it("keeps a frame of one color and what is see-through inside it", async () => {
    const hollow = await sharp({ create: { width: 40, height: 40, channels: 4, background: "#00f" } })
      .composite([
        {
          input: { create: { width: 20, height: 20, channels: 4, background: "#fff" } },
          left: 10,
          top: 10,
          blend: "dest-out",
        },
      ])
      .png()
      .toBuffer();
    const { put, stored } = await catalog({ [LOGO]: answer(new Uint8Array(hollow)) });

    expect((await put({ logo: LOGO })).status).toBe(200);
    const { data, info } = await sharp(stored[0]!.body).raw().toBuffer({ resolveWithObject: true });
    const alpha = (x: number, y: number) => data[(y * info.width + x) * info.channels + 3];
    expect([alpha(2, 2), alpha(20, 20)]).toEqual([255, 0]);
  });

  it("stores and records nothing for the same pictures again, and changes only the one that is named", async () => {
    const { put, events, stored } = await catalog({ [LOGO]: answer(logo), [SYMBOL]: answer(symbol, "image/svg+xml") });
    await put({ logo: LOGO, symbol: SYMBOL });

    expect((await put({ logo: LOGO, symbol: SYMBOL })).body.version).toBe(1);
    expect((await put({ symbol: SYMBOL })).body.version).toBe(1);
    expect(stored).toHaveLength(2);
    const removed = await put({ logo: null });
    expect(removed.body).toMatchObject({ version: 2, snapshot: { logo: null, symbol: { sourceUrl: SYMBOL } } });
    expect(await events()).toHaveLength(2);
    expect(stored).toHaveLength(2);

    // One that was taken away is stored again: its file may be gone.
    expect((await put({ logo: LOGO })).body).toMatchObject({ version: 3, snapshot: { logo: { sourceUrl: LOGO } } });
    expect(stored).toHaveLength(3);
  });

  it("keeps the file it has when another address answers with the same picture, and stores another picture", async () => {
    const moved = "https://images.scrydex.com/pokemon/sv08-logo/logo";
    const other = "https://images.scrydex.com/pokemon/sv9-logo/logo";
    const turned = new Uint8Array(await sharp(logo).rotate(90).png().toBuffer());
    const { put, stored } = await catalog({
      [LOGO]: answer(logo),
      [moved]: answer(logo),
      [other]: answer(turned),
    });
    const { url } = (await put({ logo: LOGO })).body.snapshot.logo;

    const same = await put({ logo: moved });
    expect(same.body).toMatchObject({ version: 2, snapshot: { logo: { url, sourceUrl: moved } } });
    expect(stored).toHaveLength(1);

    const changed = await put({ logo: other });
    expect(changed.body).toMatchObject({ version: 3, snapshot: { logo: { width: 20, height: 60 } } });
    expect(stored).toHaveLength(2);
  });

  it.each([
    ["another host", "https://images.example.com/pokemon/sv8-logo/logo"],
    ["another host of Scrydex's", "https://cdn.scrydex.com/pokemon/sv8-logo/logo"],
    ["no https", "http://images.scrydex.com/pokemon/sv8-logo/logo"],
    ["another port", "https://images.scrydex.com:444/pokemon/sv8-logo/logo"],
    ["a user name", "https://images.scrydex.com@example.com/pokemon/sv8-logo/logo"],
    ["another game", "https://images.scrydex.com/other/sv8-logo/logo"],
    ["a card", "https://images.scrydex.com/pokemon/sv8-1/large"],
    ["a symbol", "https://images.scrydex.com/pokemon/sv8-symbol/symbol"],
    ["a way up", "https://images.scrydex.com/pokemon/../sv8-logo/logo"],
    ["a query", `${LOGO}?size=1`],
    ["nothing", ""],
    ["a number", 5],
  ])("asks nobody for a logo at %s", async (_what, address) => {
    const { put, asked, events } = await catalog({});
    const refused = await put({ logo: address });
    expect(refused).toMatchObject({ status: 400, body: { error: { code: "validation_failed" } } });
    expect(asked).toEqual([]);
    expect(await events()).toEqual([]);
  });

  it("asks nobody when one of the two addresses is refused", async () => {
    const { put, asked } = await catalog({ [LOGO]: answer(logo) });
    expect((await put({ logo: LOGO, symbol: LOGO })).status).toBe(400);
    expect(asked).toEqual([]);
  });

  it.each([
    [
      "a redirect",
      () => answer(null!, "image/png", { status: 302, headers: { Location: "https://example.com/" } }),
      400,
    ],
    ["a file that is no picture", () => answer("<html></html>", "image/png"), 400],
    ["a page", () => answer("<html></html>", "text/html"), 400],
    ["a picture cut short", () => answer(logo.slice(0, logo.length / 2)), 400],
    ["an empty file", () => answer(new Uint8Array(0)), 400],
    ["a file that is too large", () => answer(new Uint8Array(2 * 1024 * 1024 + 1)), 400],
    ["no such set", () => answer("expansion not found", "text/plain", { status: 404 }), 400],
    ["an error of its own", () => answer("", "text/plain", { status: 503 }), 502],
  ])("changes nothing when the address answers with %s", async (_what, symbolAnswer, status) => {
    const { put, events, stored } = await catalog({ [LOGO]: answer(logo), [SYMBOL]: symbolAnswer() });
    expect((await put({ logo: LOGO, symbol: SYMBOL })).status).toBe(status);
    expect(await events()).toEqual([]);
    expect(stored).toEqual([]);
  });

  it("refuses a picture that shows nothing", async () => {
    const empty = await sharp({
      create: { width: 40, height: 40, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
    })
      .png()
      .toBuffer();
    const { put, stored } = await catalog({ [LOGO]: answer(new Uint8Array(empty)) });
    expect((await put({ logo: LOGO })).status).toBe(400);
    expect(stored).toEqual([]);
  });

  it("says so when the address does not answer at all", async () => {
    const { put } = await catalog({});
    expect(await put({ logo: LOGO })).toMatchObject({ status: 502, body: { error: { code: "provider_failed" } } });
  });

  it("refuses a body that names no picture, an id that is none, and a record that does not exist", async () => {
    const known = await catalog({ [LOGO]: answer(logo) });
    expect((await known.put({})).status).toBe(400);
    expect((await known.put([LOGO])).status).toBe(400);
    expect((await known.put({ logo: LOGO }, "sv8")).status).toBe(400);
    const unknown = await catalog({ [LOGO]: answer(logo) }, { record: false });
    expect((await unknown.put({ logo: LOGO })).status).toBe(404);
    expect(unknown.asked).toEqual([]);
  });

  it("needs the permission to change the Catalog", async () => {
    const { put, asked } = await catalog({ [LOGO]: answer(logo) }, { permissions: ["catalog.view"] });
    expect((await put({ logo: LOGO })).status).toBe(403);
    expect(asked).toEqual([]);
  });
});

it("refuses the picture Scrydex answers with for a set it has none for", async () => {
  const fetcher = async () => answer(logo)();
  const placeholders = new Set([createHash("sha256").update(logo).digest("hex")]);
  await expect(prepareReferencePicture({ kind: "logo", url: LOGO, fetcher, placeholders })).rejects.toThrow(
    "Scrydex has no logo for this set",
  );
  await expect(prepareReferencePicture({ kind: "logo", url: LOGO, fetcher })).resolves.toMatchObject({ width: 60 });
});

it("refuses a real redirect without asking where it leads", async () => {
  const asked: (string | undefined)[] = [];
  const server = createServer((request, response) => {
    asked.push(request.url);
    response.writeHead(302, { Location: "/elsewhere" }).end();
  });
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
  try {
    const { port } = server.address() as AddressInfo;
    const fetcher: typeof fetch = (_url, init) => fetch(`http://127.0.0.1:${port}/logo`, init);
    await expect(prepareReferencePicture({ kind: "logo", url: LOGO, fetcher })).rejects.toThrow(
      "leads to another address, which Catalog does not follow",
    );
    expect(asked).toEqual(["/logo"]);
  } finally {
    server.closeAllConnections();
    await new Promise((closed) => server.close(closed));
  }
});

describe("catalog.set-reference-artwork", () => {
  const operator = {
    sessionId: "sess_operator",
    tenantId: "tnt_test",
    userId: "usr_test",
    accountId: "acc_test",
    membershipId: "mem_test",
    roleKey: "platform-admin",
    permissions: ["catalog.view", "catalog.manage"],
  } satisfies ResolvedActor;

  it("is for operators who may change the Catalog, and refuses what the route refuses", async () => {
    const { services } = await catalog({ [LOGO]: answer(logo) });
    const tool = createReferenceArtworkMcpHandlers(services).toolHandlers["catalog.set-reference-artwork"]!;
    const call = (actor: ResolvedActor | null, args: Readonly<Record<string, unknown>>) =>
      tool({ actor, arguments: args } as unknown as Parameters<typeof tool>[0]);

    await expect(call(null, { referenceRecordId: RECORD, logo: LOGO })).rejects.toThrow("catalog.manage");
    await expect(
      call({ ...operator, permissions: ["catalog.view"] }, { referenceRecordId: RECORD, logo: LOGO }),
    ).rejects.toThrow("catalog.manage");
    await expect(call(operator, { referenceRecordId: RECORD, logo: "https://example.com/" })).rejects.toThrow(
      "Scrydex",
    );
    await expect(
      call(operator, { referenceRecordId: RECORD, logo: LOGO, idempotencyKey: "one", confirmationText: "yes" }),
    ).resolves.toMatchObject({ id: RECORD, version: 1, snapshot: { logo: { sourceUrl: LOGO }, symbol: null } });
  });
});
