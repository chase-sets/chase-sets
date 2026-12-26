import { t } from "@chase-sets/localization";
import type { CheckoutFulfillmentPreview, CheckoutSessionRow } from "../../../support/request-support/api-client";

export function deliveryWindowLabel(group: CheckoutFulfillmentPreview["sellerGroups"][number]) {
  return `${group.deliveryEstimate.earliestDate} - ${group.deliveryEstimate.latestDate}`;
}

export function shippingOptionLabel(option: CheckoutSessionRow["shipping_option"]) {
  switch (option) {
    case "expedited":
      return t("checkout.features.sessions.ui.checkoutPage.expedited");
    case "priority":
      return t("checkout.features.sessions.ui.checkoutPage.priority");
    default:
      return t("checkout.features.sessions.ui.checkoutPage.standard.insured");
  }
}
