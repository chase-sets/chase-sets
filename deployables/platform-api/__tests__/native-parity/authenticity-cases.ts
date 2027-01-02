import { everyCaller, type Bench } from "./bench";

const view = { needs: "authenticity.view" } as const;
const manage = { needs: "authenticity.manage" } as const;
const one = "/cases/auc_01H00000000000000000000001";
const steps = ["inbound-tracking", "receive", "inspection/start", "verdict", "forward", "return"];

/** Nobody has either permission, so the status of who may is never told. */
export async function callers(bench: Bench) {
  await everyCaller(bench, "nothing", [
    ["GET", "/cases", 200, view],
    ["GET", "/cases?status=received&limit=x", 200, view],
    ["GET", "/cases/by-order/ord_01H00000000000000000000001", 200, view],
    ["GET", one, 200, view],
    ["POST", "/cases", 201, manage],
    ...steps.map((step) => ["POST", `${one}/${step}`, 200, manage] as const),
  ]);
}

export async function bodies({ at, compare }: Bench) {
  for (const body of ["", "{", "null"])
    await compare.same(
      `the body ${JSON.stringify(body)}`,
      403,
      at("/cases", "platform admin", { method: "POST", body }),
    );
}

export async function stored({ compare, databases }: Bench) {
  await compare.rows(
    "the events",
    (side) => databases.on(side, "authenticity"),
    "SELECT to_jsonb(row)::text AS row FROM event_store_events row ORDER BY global_position",
  );
}
