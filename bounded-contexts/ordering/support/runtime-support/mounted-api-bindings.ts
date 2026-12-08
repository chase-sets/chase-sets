import {
  createEvidenceWindowSourceAdmissionMiddleware,
  createEvidenceWindowSourceRecoveryRoutes,
  type EvidenceWindowSourceRecoveryRoutesOptions,
} from "@chase-sets/platform-runtime/control-plane";
import type { OrderingOrderServices } from "../../features/orders/api/runtime";
import { createOrderingUcpHandlers } from "../ucp-support/orders";

export function createMountedOrderingApiBindings(
  services: unknown,
  recovery?: Omit<EvidenceWindowSourceRecoveryRoutesOptions, "sources">,
) {
  const orders = readOrders(services);
  const purchase = orders && hasPurchaseLookup(orders) ? orders : undefined;
  const sources = recovery && orders && "evidenceWindowSources" in orders ? orders.evidenceWindowSources : undefined;

  return {
    getPurchase: purchase?.getPurchase.bind(purchase),
    ucpHandlers: purchase && hasSaleLookup(purchase) ? createOrderingUcpHandlers(purchase) : undefined,
    evidenceWindowRecoveryRoutes:
      recovery && isEvidenceWindowSources(sources)
        ? createEvidenceWindowSourceRecoveryRoutes({ ...recovery, sources })
        : undefined,
    // Keep admission at the checkout write even if the private recovery routes cannot mount.
    evidenceWindowSourceAdmission:
      recovery && orders ? createEvidenceWindowSourceAdmissionMiddleware(recovery) : undefined,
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

function isEvidenceWindowSources(value: unknown): value is OrderingOrderServices["evidenceWindowSources"] {
  return (
    !!value &&
    typeof value === "object" &&
    "read" in value &&
    typeof value.read === "function" &&
    "close" in value &&
    typeof value.close === "function" &&
    "observe" in value &&
    typeof value.observe === "function" &&
    "release" in value &&
    typeof value.release === "function"
  );
}
