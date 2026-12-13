import { Hono } from "hono";
import { expect, it } from "vitest";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import { discoveryCategoryRoutes } from "../../features/categories/api/route";
import { getDiscoveryCategoryBySlug, listDiscoveryCategories } from "../../features/categories/read-model/queries";
import { discoveryCategorySchemaSql } from "../../features/categories/read-model/schema";
import { discoverySlugSchemaSql } from "../../support/runtime-support/slug-schema";
import {
  categoryCortenParityTarget,
  assertCategoryCortenParityDatabase,
  compareCategoryHttp,
} from "./category-corten-parity.test-support";

const target = categoryCortenParityTarget(
  process.env.DISCOVERY_CATEGORY_CORTEN_PARITY_PG_URL,
  process.env.DISCOVERY_CATEGORY_CORTEN_PARITY_PG_TOKEN,
  process.env.DISCOVERY_CATEGORY_CORTEN_PARITY_BINARY,
);
const mount = "/api/marketplace/categories";

it.skipIf(!target)("matches mounted Hono and detached Corten category list and detail GET and HEAD", async () => {
  if (!target) throw new Error("Expected category HTTP parity opt-in.");
  const pools = createMultiContextTestPools({ discovery: target.url });
  const db = await pools.discovery.connect().catch(async () => {
    await closeMultiContextTestPools(pools);
    throw new Error("Could not open the dedicated category fixture.");
  });
  try {
    await db.query("BEGIN");
    await assertCategoryCortenParityDatabase(db, target.marker);
    await db.query(discoveryCategorySchemaSql);
    await db.query(discoverySlugSchemaSql);
    await db.query(`INSERT INTO discovery_categories
      (category_id,key,slug,name,status,item_count,parent_category_id,parent_category,display_order,updated_at) VALUES
      ('root-id','root','cards','Cards','active',5,NULL,NULL,42,'2026-02-03T19:10:11.123-05:00'),
      ('active-id','deck','deck','Deck','active',1,'root-id','{"categoryId":"root-id","name":"Cards"}',1,now()),
      ('cards','singles','old singles','Singles','archived',2,'root-id','{"categoryId":"root-id","name":"Cards"}',3,now()),
      ('zero-id','zero','zero','Zero','active',0,NULL,NULL,0,now()),
      ('negative-id','negative','negative','Negative','active',-1,NULL,NULL,0,now())`);
    await db.query(`INSERT INTO discovery_slug_redirects (entity_kind,slug,entity_id,target_slug) VALUES
      ('category','retired-ref','cards','old singles'),('category','zero','cards','old singles')`);
    const app = new Hono().route(
      mount,
      discoveryCategoryRoutes({
        listCategories: (params) => listDiscoveryCategories(db, params),
        getCategoryBySlug: (slug) => getDiscoveryCategoryBySlug(db, slug),
        projectors: [],
      }),
    );
    const lists = [
      ["", ["active"], ["active-id", "root-id"]],
      ["?status=&status=archived", ["active"], ["active-id", "root-id"]],
      ["?status=archived&status=active", ["archived"], ["cards"]],
      ["?parentCategoryId=root-id&parentCategoryId=other", ["active", "root-id"], ["active-id"]],
      ["?%73tatus=archived&status=Active", ["Active"], []],
    ] as const;
    const details = [
      ["cards", "cards", "root-id"],
      ["root-id", "root-id", "root-id"],
      ["old%20singles", "old singles", "cards"],
      ["retired-ref", "retired-ref", "cards"],
      ["Cards", "Cards", null],
      ["zero", "zero", null],
      ["negative", "negative", null],
      ["missing", "missing", null],
    ] as const;
    for (const method of ["GET", "HEAD"] as const) {
      for (const [suffix, params, ids] of lists) {
        const path = mount + suffix;
        const reply = await app.request(path, { method });
        expect(reply.status).toBe(200);
        const body = method === "GET" ? await reply.json() : null;
        if (body) {
          expect(body.items.map((r: { category_id: string }) => r.category_id)).toEqual(ids);
          expect(body.total).toBe(ids.length);
          expect(body.count).toBe(ids.length);
        } else expect(await reply.text()).toBe("");
        await compareCategoryHttp(target.binary, db, method, path, params, false, {
          status: reply.status,
          contentType: reply.headers.get("content-type"),
          location: reply.headers.get("location"),
          body,
        });
      }
      for (const [suffix, reference, id] of details) {
        const path = mount + "/" + suffix;
        const reply = await app.request(path, { method });
        expect(reply.status).toBe(id === null ? 404 : 200);
        const body = method === "GET" ? await reply.json() : null;
        if (method === "HEAD") expect(await reply.text()).toBe("");
        else if (id === null) expect(body).toEqual({ error: { code: "not_found", message: "Category not found." } });
        else if (id === "root-id")
          expect(body).toMatchObject({
            category_id: id,
            parent_category: null,
            updated_at: "2026-02-04T00:10:11.123Z",
          });
        else
          expect(body).toMatchObject({
            category_id: id,
            status: "archived",
            parent_category: { categoryId: "root-id", name: "Cards" },
          });
        await compareCategoryHttp(target.binary, db, method, path, [reference], true, {
          status: reply.status,
          contentType: reply.headers.get("content-type"),
          location: reply.headers.get("location"),
          body,
        });
      }
    }
  } finally {
    try {
      await db.query("ROLLBACK");
    } finally {
      db.release();
      await closeMultiContextTestPools(pools);
    }
  }
});
