export const reviewsIntegrationsEnglishTranslations = {
  "reputation.features.reviews.integrations.source.sourceSchema.create.table.if.not.exists.reputation":
    "\nCREATE TABLE IF NOT EXISTS marketplace_review_account_sources (\n  account_id text PRIMARY KEY,\n  display_name text NOT NULL,\n  status text NOT NULL,\n  updated_at timestamptz NOT NULL\n);\n\nCREATE INDEX IF NOT EXISTS marketplace_review_account_sources_status_idx\n  ON marketplace_review_account_sources (status, updated_at DESC, account_id ASC);\n\nCREATE TABLE IF NOT EXISTS marketplace_review_order_sources (\n  order_id text PRIMARY KEY,\n  buyer_account_id text NOT NULL,\n  seller_account_id text NOT NULL,\n  status text NOT NULL,\n  created_at timestamptz NOT NULL,\n  updated_at timestamptz NOT NULL,\n  cancelled_at timestamptz NULL,\n  ready_for_fulfillment_at timestamptz NULL\n);\n\nCREATE INDEX IF NOT EXISTS marketplace_review_order_sources_buyer_idx\n  ON marketplace_review_order_sources (buyer_account_id, updated_at DESC, order_id DESC);\n\nCREATE INDEX IF NOT EXISTS marketplace_review_order_sources_seller_idx\n  ON marketplace_review_order_sources (seller_account_id, updated_at DESC, order_id DESC);\n\nCREATE TABLE IF NOT EXISTS marketplace_review_shipment_sources (\n  shipment_id text PRIMARY KEY,\n  order_id text NOT NULL,\n  status text NOT NULL,\n  created_at timestamptz NOT NULL,\n  updated_at timestamptz NOT NULL,\n  dispatched_at timestamptz NULL,\n  delivered_at timestamptz NULL,\n  returned_at timestamptz NULL,\n  exception_raised_at timestamptz NULL\n);\n\nCREATE INDEX IF NOT EXISTS marketplace_review_shipment_sources_order_idx\n  ON marketplace_review_shipment_sources (order_id, updated_at DESC, shipment_id DESC);\n",
  "reputation.features.reviews.integrations.notifications.notificationIntents.reviewOpportunity.title":
    "You can now review order {orderReference}",
  "reputation.features.reviews.integrations.notifications.notificationIntents.reviewOpportunity.body":
    "Your order is delivered -- leave a review for {subjectLabel}.",
  "reputation.features.reviews.integrations.notifications.notificationIntents.reviewReminder.title":
    "Reminder: review order {orderReference}",
  "reputation.features.reviews.integrations.notifications.notificationIntents.reviewReminder.body":
    "You still have time to leave a review for {subjectLabel}.",
  "reputation.features.reviews.integrations.notifications.notificationIntents.reviewRevealed.title":
    "A review on order {orderReference} is now visible",
  "reputation.features.reviews.integrations.notifications.notificationIntents.reviewRevealed.body":
    "{authorLabel} left you a review. You can now view it and respond.",
} as const;
