import type { OrderingOrderServices } from "../../features/orders/api/runtime";
import { createOrderingUcpHandlers } from "../ucp-support/orders";

export function createMountedOrderingApiBindings(services: unknown) {
  const orders = readOrders(services);
  const purchase = orders && hasPurchaseLookup(orders) ? orders : undefined;

  return {
    getPurchase: purchase?.getPurchase.bind(purchase),
    ucpHandlers: purchase && hasSaleLookup(purchase) ? createOrderingUcpHandlers(purchase) : undefined,
  };
}

function readOrders(services: unknown): object | undefined {
  if (!services || typeof services !== "object" || !("orders" in services)) return undefined;
  const { orders } = services;
  return orders && typeof orders === "object" ? orders : undefined;
}

function hasPurchaseLookup(orders: object): orders is Pick<OrderingOrderServices, "getPurchase"> {
  return "getPurchase" in orders && typeof orders.getPurchase === "function";
}

function hasSaleLookup(orders: object): orders is Pick<OrderingOrderServices, "getSale"> {
  return "getSale" in orders && typeof orders.getSale === "function";
}
