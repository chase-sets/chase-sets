import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { describe, expect, it, vi } from "vitest";
import { getSourceObservationDetail } from "../../read-model/queries";
import { catalogIntegrationDataGovernancePolicies } from "../governance/catalog-integration-data-governance";
import type { SourceObservationRouteServices } from "../route";
import { buildApp, viewOnlyActor } from "./route-test-harness";

const binary = process.env.CATALOG_SOURCE_OBSERVATION_DETAIL_PARITY_BINARY;
if (binary !== undefined && (!isAbsolute(binary) || /^[/\\]{2}/u.test(binary))) {
  throw new Error("Catalog detail parity requires a local, absolute path to the Rust probe.");
}

const id = " obs'/synthetic ";
const route = "/source-observations/" + encodeURIComponent(id);
const governedKeys = [
  ...new Set(catalogIntegrationDataGovernancePolicies.flatMap((policy) => policy.redactedPathPatterns)),
].map((key) => `prefix-${key.toUpperCase()}-suffix`);
const governed = Object.fromEntries(governedKeys.map((key) => [key, { nested: "synthetic" }]));
const redacted = Object.fromEntries(governedKeys.map((key) => [key, "<redacted>"]));
const ordinary = { "seller-id": 5, label: "token", İNVENTORY: "unchanged", finite: 12.875 };
const observation = {
  observation_id: id,
  source_payload: { items: [null, ordinary, governed], enabled: true },
  normalized: { price: 1, inventory: true },
  source_updated_at: null,
  observed_at: "2026-01-02T03:04:05.010006Z",
  promoted_at: null,
  updated_at: "2026-01-02T03:04:05.000007Z",
};
const publicObservation = { ...observation, source_payload: { items: [null, ordinary, redacted], enabled: true } };
const missing = { error: { code: "not_found", message: "Source observation not found." } };
const cases = [
  {
    name: "nested governed payload",
    rows: [observation, { source_payload: "ignored second row" }],
    body: publicObservation,
  },
  {
    name: "nullable raw payload",
    rows: [{ ...observation, source_payload: null }],
    body: { ...observation, source_payload: null },
  },
  { name: "not found", rows: [], body: null },
  {
    name: "first known picture host",
    rows: [
      {
        ...observation,
        provider_key: "scrydex",
        normalized: {
          imageUrls: [
            "https://images.example/not-allowed.png",
            "https://cdn.scrydex.com/card.png",
            "https://images.scrydex.com/later.png",
          ],
        },
      },
    ],
    body: {
      ...observation,
      source_payload: publicObservation.source_payload,
      provider_key: "scrydex",
      normalized: {
        imageUrls: [
          "https://images.example/not-allowed.png",
          "https://cdn.scrydex.com/card.png",
          "https://images.scrydex.com/later.png",
        ],
      },
      picture_url: "https://cdn.scrydex.com/card.png",
    },
  },
  {
    name: "empty URL query and fragment are allowed",
    rows: [
      {
        ...observation,
        provider_key: "scrydex",
        normalized: { imageUrls: ["https://images.scrydex.com/card.png?#"] },
      },
    ],
    body: {
      ...observation,
      source_payload: publicObservation.source_payload,
      provider_key: "scrydex",
      normalized: { imageUrls: ["https://images.scrydex.com/card.png?#"] },
      picture_url: "https://images.scrydex.com/card.png?#",
    },
  },
  {
    name: "timestamped scryfall picture",
    rows: [
      {
        ...observation,
        provider_key: "scryfall",
        normalized: { imageUrls: ["https://cards.scryfall.io/card.png?123"] },
      },
    ],
    body: {
      ...observation,
      source_payload: publicObservation.source_payload,
      provider_key: "scryfall",
      normalized: { imageUrls: ["https://cards.scryfall.io/card.png?123"] },
      picture_url: "https://cards.scryfall.io/card.png?123",
    },
  },
  {
    name: "missing normalized picture list",
    rows: [{ ...observation, provider_key: "scrydex", normalized: null }],
    body: {
      ...observation,
      source_payload: publicObservation.source_payload,
      provider_key: "scrydex",
      normalized: null,
      picture_url: null,
    },
  },
  {
    name: "non-list image URLs",
    rows: [{ ...observation, provider_key: "scrydex", normalized: { imageUrls: "not-a-list" } }],
    body: {
      ...observation,
      source_payload: publicObservation.source_payload,
      provider_key: "scrydex",
      normalized: { imageUrls: "not-a-list" },
      picture_url: null,
    },
  },
];
type Statement = { sql: string; parameters: readonly unknown[] };

function mounted(rows: (typeof cases)[number]["rows"], actor = viewOnlyActor) {
  const statements: Statement[] = [];
  const db: PgQueryable = {
    query: vi.fn(async (sql: string, parameters: readonly unknown[] = []) => {
      statements.push({ sql, parameters });
      return { rows, rowCount: rows.length };
    }),
  };
  const services = {
    getSourceObservationDetail: (id) => getSourceObservationDetail(db, id),
  } satisfies Pick<SourceObservationRouteServices, "getSourceObservationDetail">;
  return { app: buildApp(services as SourceObservationRouteServices, undefined, actor), statements };
}

function probe(executable: string, frame: unknown): unknown {
  try {
    return JSON.parse(
      execFileSync(executable, [], {
        encoding: "utf8",
        env: {},
        input: JSON.stringify(frame),
        maxBuffer: 128 * 1024,
        timeout: 5_000,
      }),
    );
  } catch {
    throw new Error("Catalog detail probe did not return one valid bounded frame.");
  }
}

describe("Catalog Source Observation detail read parity", () => {
  it.each(cases)("preserves the mounted Hono contract for $name", async ({ rows, body }) => {
    const { app, statements } = mounted(rows);
    const response = await app.request(route);
    expect(response.status).toBe(body === null ? 404 : 200);
<<<<<<< ours
    await expect(response.json()).resolves.toEqual(
      body ? { ...body, picture_url: body.picture_url ?? null } : missing,
    );
=======
    await expect(response.json()).resolves.toEqual(body ? { ...body, picture_url: null } : missing);
>>>>>>> theirs
    expect(statements).toEqual([
      {
        sql: expect.stringMatching(/^SELECT \*, .* FROM catalog_source_observations WHERE observation_id = \$1$/u),
        parameters: [id],
      },
    ]);
    expect(statements[0]?.sql).not.toContain(id);
  });

  it("preserves HEAD and denies unauthorized GET and HEAD before reading", async () => {
    const { app } = mounted([observation]);
    const head = await app.request(route, { method: "HEAD" });
    expect(head.status).toBe(200);
    await expect(head.text()).resolves.toBe("");
    const emptyHead = await mounted([]).app.request(route, { method: "HEAD" });
    expect(emptyHead.status).toBe(404);
    await expect(emptyHead.text()).resolves.toBe("");
    for (const [actor, status] of [
      [null, 401],
      [{ permissions: [] }, 403],
    ] as const) {
      const { app, statements } = mounted([], actor);
      for (const method of ["GET", "HEAD"]) {
        expect((await app.request(route, { method })).status).toBe(status);
      }
      expect(statements).toEqual([]);
    }
  });

  it.skipIf(!binary)("matches the mounted query and first-row body with the actual Rust probe", async () => {
    if (!binary) throw new Error("Expected the Rust probe.");
    for (const { rows } of cases) {
      const { app, statements } = mounted(rows);
      const response = await app.request(route);
      const body = response.ok ? await response.json() : null;
      expect(statements).toHaveLength(1);
      expect(probe(binary, { id, rows })).toEqual({ statement: statements[0], body });
    }
  });
});
