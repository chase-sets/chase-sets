import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { saleCost, saleEarnings, summarizeEarnings, type EarningsPart, type SaleEarnings } from "../domain/earnings";
import { readSoldLines, readSoldOrders, readTcgplayerConnections } from "../read-model/sales";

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

/** What Inventory and Fulfillment know about a sale. Without a host that has them, those parts are unknown. */
export type SaleEarningsPorts = Readonly<{
  /** What the units of a stock reduction cost, by the reduction's event id. */
  readSoldStockCosts?: (
    accountId: string,
    sales: readonly Readonly<{ itemId: string; eventId: string }>[],
  ) => Promise<ReadonlyMap<string, Readonly<{ cents: string | null; estimated: boolean }>>>;
  /** What each order paid for postage, in US cents and in the order asked. */
  readOrderPostage?: (
    input: Readonly<{
      tenantId: string;
      accountId: string;
      orders: readonly Readonly<{ connectionId: string; providerKey: string; externalOrderReference: string }>[];
    }>,
  ) => Promise<readonly (number | null)[]>;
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
  items: readonly SaleEarningsItem[];
  next: number | null;
  previous: number | null;
}>;
export type SaleEarningsItem = Omit<SaleEarnings, "gross" | "refund" | "fees" | "postage" | "cost" | "earned"> &
  Readonly<{
    gross: string | null;
    refund: string;
    fees: string | null;
    postage: string | null;
    cost: string | null;
    earned: string | null;
  }>;
export type SaleEarningsServices = Readonly<{
  read: (
    input: Readonly<{ tenantId: string; accountId: string; days: EarningsPeriod; offset: number }>,
  ) => Promise<SaleEarningsView>;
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

export function createSaleEarnings(db: PgQueryable, ports: SaleEarningsPorts): SaleEarningsServices {
  return {
    async read({ tenantId, accountId, days, offset }) {
      const found = await readSoldOrders(db, accountId, days, maxEarningsOrders + 1);
      const orders = found.slice(0, maxEarningsOrders);
      const connections = await readTcgplayerConnections(db, accountId);
      const sold = await readSoldLines(db, connections, orders);
      const [costs, postage] = await Promise.all([
        ports.readSoldStockCosts?.(
          accountId,
          sold.flat().filter((line) => line !== null),
        ),
        // A seller who connected again can have labels for one order under both connections.
        ports.readOrderPostage?.({
          tenantId,
          accountId,
          orders: orders.flatMap((order) =>
            connections.map((connectionId) => ({
              connectionId,
              providerKey: "tcgplayer",
              externalOrderReference: order.orderNumber,
            })),
          ),
        }),
      ]);
      const sales = orders.map((order, index) => {
        const paid = (postage?.slice(index * connections.length, (index + 1) * connections.length) ?? []).filter(
          (cents) => cents !== null,
        );
        return saleEarnings(
          order,
          paid.length ? paid.reduce((total, cents) => total + cents, 0) : null,
          saleCost(sold[index]!, costs ?? new Map()),
        );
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
        items: sales.slice(offset, offset + pageSize).map(item),
        next: offset + pageSize < sales.length ? offset + pageSize : null,
        previous: offset > 0 ? Math.max(0, offset - pageSize) : null,
      };
    },
  };
}
