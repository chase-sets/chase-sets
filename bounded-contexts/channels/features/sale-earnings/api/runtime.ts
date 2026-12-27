import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  fitsStampedLetter,
  saleCost,
  saleEarnings,
  summarizeEarnings,
  type ChannelSale,
  type EarningsPart,
  type SaleEarnings,
  type SoldLine,
} from "../domain/earnings";
import { readSaleConnections, readSoldOrders, type SoldOrder } from "../read-model/sales";
import type { createStampCost } from "./stamp-cost";

export const earningsPeriods = [7, 30, 90] as const;
export type EarningsPeriod = (typeof earningsPeriods)[number];
export const defaultEarningsPeriod: EarningsPeriod = 30;
const pageSize = 20;
/** The most orders one period is added up from. Past it, the newest are used and the answer says so. */
export const maxEarningsOrders = 10_000;

/** Costs and fees together show the seller's margins, so the reader must be allowed to see each part. */
export const saleEarningsPermissions = ["orders.view", "inventory.view", "payouts.view"] as const;

/** The period and first sale a caller asked for, or null when either is not one that can be read. */
export function earningsPage(asked: number, offset: number) {
  const days = earningsPeriods.find((period) => period === asked);
  return days === undefined || !Number.isSafeInteger(offset) || offset < 0 || offset > maxEarningsOrders
    ? null
    : { days, offset };
}

/** One paid Chase Sets order. Money is in US cents. */
export type ChaseSetsSale = Omit<ChannelSale, "channel"> &
  Readonly<{
    /** What its labels cost, or null while that is not settled. */
    postage: number | null;
    /** The stock it took, with a null while that does not cover every unit it sold. */
    lines: readonly (SoldLine | null)[];
  }>;

/** What the rest of Chase Sets knows about sales. Without a host that has it, that part is left out or unknown. */
export type SaleEarningsPorts = Readonly<{
  /** What the units of a stock reduction cost, by the reduction's event id. */
  readSoldStockCosts?: (
    accountId: string,
    sales: readonly Readonly<{ itemId: string; eventId: string }>[],
  ) => Promise<ReadonlyMap<string, Readonly<{ cents: string | null; estimated: boolean }>>>;
  /**
   * What each order paid for postage, in US cents and in the order asked: "none" when no label from
   * here stands for it, and null while that is not settled.
   */
  readOrderPostage?: (
    input: Readonly<{
      tenantId: string;
      accountId: string;
      orders: readonly Readonly<{ connectionId: string; providerKey: string; externalOrderReference: string }>[];
    }>,
  ) => Promise<readonly (number | "none" | null)[]>;
  /** The newest orders a seller was paid for on Chase Sets itself in the last `days` days, at most `limit`. */
  readChaseSetsSales?: (
    input: Readonly<{ accountId: string; days: number; limit: number }>,
  ) => Promise<readonly ChaseSetsSale[]>;
}>;

export type SaleEarningsView = Readonly<{
  days: EarningsPeriod;
  /** True when the period has more orders than are added up. */
  limited: boolean;
  orderCount: number;
  completeCount: number;
  missing: Readonly<Record<EarningsPart, number>>;
  gross: string;
  refund: string;
  fees: string;
  postage: string;
  cost: string;
  earned: string;
  estimated: boolean;
  /** What the seller says one stamped letter costs, or null when they have not said. */
  stampCost: string | null;
  /** Shipped orders with no label from here that fit in one letter. They count at that cost once it is set. */
  stampCount: number;
  items: readonly SaleEarningsItem[];
  next: number | null;
  previous: number | null;
}>;
export type SaleEarningsItem = Omit<SaleEarnings, "gross" | "refund" | "fees" | "postage" | "cost" | "earned"> &
  Readonly<{
    gross: string | null;
    refund: string | null;
    fees: string | null;
    postage: string | null;
    cost: string | null;
    earned: string | null;
  }>;
export type SaleEarningsServices = Readonly<{
  read: (
    input: Readonly<{ tenantId: string; accountId: string; days: EarningsPeriod; offset: number }>,
  ) => Promise<SaleEarningsView>;
  /** Used for every sale it fits, past ones too. Null stops counting them. */
  saveStampCost: ReturnType<typeof createStampCost>["save"];
}>;

function dollars(cents: number): string;
function dollars(cents: number | null): string | null;
function dollars(cents: number | null) {
  return cents === null ? null : (cents / 100).toFixed(2);
}

function item(sale: SaleEarnings): SaleEarningsItem {
  return {
    ...sale,
    gross: dollars(sale.gross),
    refund: dollars(sale.refund),
    fees: dollars(sale.fees),
    postage: dollars(sale.postage),
    cost: dollars(sale.cost),
    earned: dollars(sale.earned),
  };
}

function chaseSetsOrder({ lines, postage, ...sale }: ChaseSetsSale): SoldOrder {
  return { sale: { channel: "chase-sets", ...sale }, lines, postage, shipped: false };
}

export function createSaleEarnings(
  db: PgQueryable,
  ports: SaleEarningsPorts,
  stampCosts: Pick<ReturnType<typeof createStampCost>, "read">,
): Pick<SaleEarningsServices, "read"> {
  return {
    async read({ tenantId, accountId, days, offset }) {
      const [connections, stampCost] = await Promise.all([
        readSaleConnections(db, accountId),
        stampCosts.read(accountId),
      ]);
      const limit = maxEarningsOrders + 1;
      const [channelOrders, chaseSetsSales] = await Promise.all([
        readSoldOrders(db, accountId, connections, days, limit),
        ports.readChaseSetsSales?.({ accountId, days, limit }),
      ]);
      const found = [...channelOrders, ...(chaseSetsSales ?? []).map(chaseSetsOrder)].sort(
        (left, right) => Date.parse(right.sale.soldAt) - Date.parse(left.sale.soldAt),
      );
      const orders = found.slice(0, maxEarningsOrders);
      const [costs, channelPostage] = await Promise.all([
        ports.readSoldStockCosts?.(
          accountId,
          orders.flatMap(({ lines }) => lines.filter((line) => line !== null)),
        ),
        // A seller who connected again can have labels for one order under both connections.
        ports.readOrderPostage?.({
          tenantId,
          accountId,
          orders: orders.flatMap(({ sale }) =>
            connections[sale.channel].map((connectionId) => ({
              connectionId,
              providerKey: sale.channel,
              externalOrderReference: sale.orderNumber,
            })),
          ),
        }),
      ]);
      let asked = 0;
      let stampCount = 0;
      const sales = orders.map(({ sale, lines, shipped, postage }) => {
        const labels = channelPostage?.slice(asked, (asked += connections[sale.channel].length)) ?? [];
        const paid = labels.filter((cents) => typeof cents === "number");
        const cost = saleCost(lines, costs ?? new Map());
        if (postage !== undefined) return saleEarnings(sale, postage, cost);
        if (paid.length)
          return saleEarnings(
            sale,
            paid.reduce((total, cents) => total + cents, 0),
            cost,
          );
        const unlabeled = labels.length > 0 && labels.every((label) => label === "none");
        if (!shipped || !unlabeled || !fitsStampedLetter(sale)) return saleEarnings(sale, null, cost);
        stampCount += 1;
        return saleEarnings(sale, stampCost, cost, stampCost !== null);
      });
      const total = summarizeEarnings(sales);
      return {
        days,
        limited: found.length > orders.length,
        ...total,
        gross: dollars(total.gross),
        refund: dollars(total.refund),
        fees: dollars(total.fees),
        postage: dollars(total.postage),
        cost: dollars(total.cost),
        earned: dollars(total.earned),
        stampCost: dollars(stampCost),
        stampCount,
        items: sales.slice(offset, offset + pageSize).map(item),
        next: offset + pageSize < sales.length ? offset + pageSize : null,
        previous: offset > 0 ? Math.max(0, offset - pageSize) : null,
      };
    },
  };
}
