import { describe, expect, expectTypeOf, it } from "vitest";
import {
  createId,
  createInternalId,
  parseAccountId,
  parseListingId,
  parseOrderId,
  parseShipmentId,
  parseStrictTypedUlid,
  parseSupportRequestId,
  parseUserId,
  typedUlidTime,
  type EnforcementActionId,
  type ListingEnforcementActionId,
  type OrderGroupId,
  type OrderId,
  type ReportedContentActionId,
  type ShipmentGroupId,
  type ShipmentId,
} from "./typed-ids";

describe("createInternalId", () => {
  it("creates distinct, prefixed UUIDs", () => {
    const first = createInternalId("job");
    const second = createInternalId("job");

    expect(first).toMatch(/^job_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(second).toMatch(/^job_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(second).not.toBe(first);
  });
});

describe("group ids", () => {
  it.each(["ogr", "shg"] as const)("round-trips a generated %s_ id", (prefix) => {
    const id = createId(prefix);
    expect(parseStrictTypedUlid(id, prefix)).toBe(id);
  });

  it.each(["ogr", "shg"] as const)("rejects malformed %s_ ids", (prefix) => {
    for (const body of [
      "",
      "01ARYZ6S41TSV4RRFFQ69G5FA",
      "01ARYZ6S41TSV4RRFFQ69G5FAI",
      "81ARYZ6S41TSV4RRFFQ69G5FAV",
      "01aryz6s41tsv4rrffq69g5fav",
      "01ARYZ6S41TSV4RRFFQ69G5FAV0",
    ]) {
      expect(() => parseStrictTypedUlid(`${prefix}_${body}`, prefix)).toThrow();
    }
  });

  it.each([
    ["ogr", "shg"],
    ["shg", "ogr"],
    ["ogr", "ord"],
    ["shg", "shp"],
    ["ord", "ogr"],
    ["shp", "shg"],
  ] as const)("rejects %s_ ids at a %s_ boundary", (source, target) => {
    expect(() => parseStrictTypedUlid(createId(source), target)).toThrow();
  });

  it("keeps group and member types distinct", () => {
    expectTypeOf(createId("ogr")).toEqualTypeOf<OrderGroupId>();
    expectTypeOf(parseStrictTypedUlid(createId("ogr"), "ogr")).toEqualTypeOf<OrderGroupId>();
    expectTypeOf(createId("shg")).toEqualTypeOf<ShipmentGroupId>();
    expectTypeOf(parseStrictTypedUlid(createId("shg"), "shg")).toEqualTypeOf<ShipmentGroupId>();
    expectTypeOf<OrderGroupId>().not.toMatchTypeOf<ShipmentGroupId>();
    expectTypeOf<ShipmentGroupId>().not.toMatchTypeOf<OrderGroupId>();
    expectTypeOf<OrderGroupId>().not.toMatchTypeOf<OrderId>();
    expectTypeOf<OrderId>().not.toMatchTypeOf<OrderGroupId>();
    expectTypeOf<ShipmentGroupId>().not.toMatchTypeOf<ShipmentId>();
    expectTypeOf<ShipmentId>().not.toMatchTypeOf<ShipmentGroupId>();
  });
});

describe("parseStrictTypedUlid", () => {
  it.each(["enf", "sup"] as const)("round-trips a generated %s_ id", (prefix) => {
    const id = createId(prefix);
    expect(parseStrictTypedUlid(id, prefix)).toBe(id);
  });

  it.each([
    ["empty body", "enf_"],
    ["short body", "enf_01ARYZ6S41TSV4RRFFQ69G5FA"],
    ["invalid alphabet", "enf_01ARYZ6S41TSV4RRFFQ69G5FAI"],
    ["invalid timestamp range", "enf_81ARYZ6S41TSV4RRFFQ69G5FAV"],
    ["non-canonical lowercase", "enf_01aryz6s41tsv4rrffq69g5fav"],
    ["wrong prefix", "sup_01ARYZ6S41TSV4RRFFQ69G5FAV"],
  ])("rejects an enforcement id with %s", (_case, value) => {
    expect(() => parseStrictTypedUlid(value, "enf")).toThrow();
  });

  it.each([
    "sup_",
    "sup_01ARYZ6S41TSV4RRFFQ69G5FA",
    "sup_01ARYZ6S41TSV4RRFFQ69G5FAI",
    "sup_81ARYZ6S41TSV4RRFFQ69G5FAV",
    "enf_01ARYZ6S41TSV4RRFFQ69G5FAV",
  ])("rejects a malformed support-request id: %s", (value) => {
    expect(() => parseStrictTypedUlid(value, "sup")).toThrow();
  });
});

describe("parseListingId", () => {
  it.each([
    createId("lst"),
    "lst_f46cffe263134fbdaa36159b52f24c09",
    "lst_slc_chk_01_sll-2",
    "lst_pricing_rec_1_2",
    "lst_a:b.c,d=e|f%20",
    `lst_${"a".repeat(1020)}`,
  ])("reads %s", (id) => {
    expect(parseListingId(id)).toBe(id);
  });

  it.each([
    "",
    "lst",
    "lst_",
    createId("rev"),
    "LST_1",
    " lst_1",
    "lst_1\n",
    "lst_1 2",
    "lst_1/2",
    "lst_\u00e9",
    `lst_${"a".repeat(1021)}`,
  ])("refuses %j", (value) => {
    expect(() => parseListingId(value)).toThrow();
  });
});

describe("parseUserId", () => {
  it.each([createId("usr"), "usr_platform_admin", "usr_a-1", `usr_${"a".repeat(128)}`])("reads %s", (id) => {
    expect(parseUserId(id)).toBe(id);
  });

  it.each(["", "usr_", createId("acc"), "usr_1 ", "usr_1:2", "usr_1\n", `usr_${"a".repeat(129)}`])(
    "refuses %j",
    (value) => {
      expect(() => parseUserId(value)).toThrow();
    },
  );
});

describe("parseAccountId", () => {
  it.each([
    createId("acc"),
    "acc_platform_admin",
    "acc_seed_demo_account",
    "acc_identity_system",
    "acc_Partner-1",
    `acc_${"a".repeat(128)}`,
  ])("reads %s", (id) => {
    expect(parseAccountId(id)).toBe(id);
  });

  it.each([
    "",
    "acc",
    "acc_",
    createId("usr"),
    "ACC_1",
    " acc_1",
    "acc_1 ",
    "acc_1\n",
    "acc_1 2",
    "acc_1:2",
    "acc_1/2",
    "acc_\u00e9",
    `acc_${"a".repeat(129)}`,
  ])("refuses %j", (value) => {
    expect(() => parseAccountId(value)).toThrow();
  });
});

describe("parseShipmentId", () => {
  it.each([
    createId("shp"),
    // Fulfillment derives this form from the Order. Its first character can be beyond a ULID's time.
    "shp_8Z5W4T3R2Q1P0N9M8K7J6H5G4F",
    "shp_ZZZZZZZZZZZZZZZZZZZZZZZZZZ",
    "shp_seed_awaiting_label",
  ])("reads %s", (id) => {
    expect(parseShipmentId(id)).toBe(id);
  });

  it.each([
    "",
    "shp_",
    createId("ord"),
    createId("shg"),
    "shp_bad",
    "shp_seed_",
    "shp_seed_Label",
    "shp_01ARYZ6S41TSV4RRFFQ69G5FA",
    "shp_01ARYZ6S41TSV4RRFFQ69G5FAI",
    "shp_01aryz6s41tsv4rrffq69g5fav",
    "shp_01ARYZ6S41TSV4RRFFQ69G5FAV0",
    "shp_01ARYZ6S41TSV4RRFFQ69G5FAV\n",
  ])("refuses %j", (value) => {
    expect(() => parseShipmentId(value)).toThrow();
  });
});

describe("parseOrderId", () => {
  it.each([createId("ord"), "ord_seed_review_eligible", "ord_seed_2"])("reads %s", (id) => {
    expect(parseOrderId(id)).toBe(id);
  });

  it.each([
    "",
    "ord_",
    createId("shp"),
    "ord_bad",
    "ord_seed_",
    "ord_seed_Review",
    "ord_81ARYZ6S41TSV4RRFFQ69G5FAV",
    "ord_01aryz6s41tsv4rrffq69g5fav",
    "ord_seed_1\n",
  ])("refuses %j", (value) => {
    expect(() => parseOrderId(value)).toThrow();
  });
});

describe("parseSupportRequestId", () => {
  it.each([
    createId("sup"),
    // Platform Operations derives this form for a request opened because a reservation was released.
    "sup_9f86d081884c7d659a2feaa0c5",
    "sup_00000000000000000000000000",
    "sup_seed_active_product_not_received",
  ])("reads %s", (id) => {
    expect(parseSupportRequestId(id)).toBe(id);
  });

  it.each([
    "",
    "sup_",
    createId("ord"),
    "sup_1",
    "sup_seed_",
    "sup_seed_Case",
    "sup_9f86d081884c7d659a2feaa0c",
    "sup_9f86d081884c7d659a2feaa0c55",
    "sup_9f86d081884c7d659a2feaa0cg",
    "sup_9F86d081884c7d659a2feaa0c5",
    "sup_81ARYZ6S41TSV4RRFFQ69G5FAV",
    "sup_9f86d081884c7d659a2feaa0c5\n",
  ])("refuses %j", (value) => {
    expect(() => parseSupportRequestId(value)).toThrow();
  });
});

describe("listing enforcement ids", () => {
  it.each(["lea", "rca"] as const)("round-trips a generated %s_ id", (prefix) => {
    const id = createId(prefix);
    expect(parseStrictTypedUlid(id, prefix)).toBe(id);
  });

  it.each(["lea", "rca"] as const)("rejects malformed %s_ ids", (prefix) => {
    for (const body of [
      "",
      "01ARYZ6S41TSV4RRFFQ69G5FA",
      "01ARYZ6S41TSV4RRFFQ69G5FAI",
      "81ARYZ6S41TSV4RRFFQ69G5FAV",
      "01aryz6s41tsv4rrffq69g5fav",
      "01ARYZ6S41TSV4RRFFQ69G5FAV0",
    ]) {
      expect(() => parseStrictTypedUlid(`${prefix}_${body}`, prefix)).toThrow();
    }
  });

  it.each([
    ["lea", "enf"],
    ["enf", "lea"],
    ["lea", "rca"],
    ["rca", "lea"],
    ["rca", "rpt"],
    ["rpt", "rca"],
  ] as const)("rejects %s_ ids at a %s_ boundary", (source, target) => {
    expect(() => parseStrictTypedUlid(createId(source), target)).toThrow();
  });

  it("keeps listing and account enforcement identities distinct", () => {
    expectTypeOf(createId("lea")).toEqualTypeOf<ListingEnforcementActionId>();
    expectTypeOf(parseStrictTypedUlid(createId("rca"), "rca")).toEqualTypeOf<ReportedContentActionId>();
    expectTypeOf<ListingEnforcementActionId>().not.toMatchTypeOf<EnforcementActionId>();
    expectTypeOf<EnforcementActionId>().not.toMatchTypeOf<ListingEnforcementActionId>();
    expectTypeOf<ReportedContentActionId>().not.toMatchTypeOf<ListingEnforcementActionId>();
  });
});

describe("typedUlidTime", () => {
  it("reads when a typed ULID was made", () => {
    expect(typedUlidTime("acc_01ARZ3NDEKTSV4RRFFQ69G5FAV")).toBe(Date.parse("2016-07-30T23:54:10.259Z"));
  });

  it.each(["acc_seller", "01ARZ3NDEKTSV4RRFFQ69G5FAV", "acc_01arz3ndektsv4rrffq69g5fav", ""])(
    "has no time for %j",
    (value) => {
      expect(typedUlidTime(value)).toBeNull();
    },
  );
});
