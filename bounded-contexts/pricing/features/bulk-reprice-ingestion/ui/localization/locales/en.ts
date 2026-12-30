export const bulkRepriceEnglishTranslations = {
  "pricing.features.bulkRepriceIngestion.api.route.authentication.context.missing": "Authentication context missing.",
  "pricing.features.bulkRepriceIngestion.api.route.authentication.required": "Authentication required.",
  "pricing.features.bulkRepriceIngestion.api.route.forbidden": "Forbidden.",
  "pricing.features.bulkRepriceIngestion.api.route.job.not.found": "Bulk reprice job not found.",
  "pricing.features.bulkRepriceIngestion.api.route.rate.limited": "Too many bulk reprice uploads. Try again shortly.",
  "pricing.features.bulkRepriceIngestion.api.route.request.failed": "Request failed.",
  "pricing.features.bulkRepriceIngestion.ui.bulkRepricePage.applied": "Applied",
  "pricing.features.bulkRepriceIngestion.ui.bulkRepricePage.bulk.reprice": "Bulk reprice",
  "pricing.features.bulkRepriceIngestion.ui.bulkRepricePage.cancel": "Cancel job",
  "pricing.features.bulkRepriceIngestion.ui.bulkRepricePage.completed": "Completed",
  "pricing.features.bulkRepriceIngestion.ui.bulkRepricePage.csv.file": "CSV file",
  "pricing.features.bulkRepriceIngestion.ui.bulkRepricePage.download.results": "Download results CSV",
  "pricing.features.bulkRepriceIngestion.ui.bulkRepricePage.download.template": "Download CSV template",
  "pricing.features.bulkRepriceIngestion.ui.bulkRepricePage.failed": "Failed",
  "pricing.features.bulkRepriceIngestion.ui.bulkRepricePage.job.reconnecting":
    "Pricing is reconnecting. The latest job status will appear once the connection is confirmed.",
  "pricing.features.bulkRepriceIngestion.ui.bulkRepricePage.job.status": "Job status",
  "pricing.features.bulkRepriceIngestion.ui.bulkRepricePage.progress": "Progress",
  "pricing.features.bulkRepriceIngestion.ui.bulkRepricePage.recommendations": "Recommendations",
  "pricing.features.bulkRepriceIngestion.ui.bulkRepricePage.rows.of.total": "of {total} rows",
  "pricing.features.bulkRepriceIngestion.ui.bulkRepricePage.seller": "Seller",
  "pricing.features.bulkRepriceIngestion.ui.bulkRepricePage.unavailable":
    "Bulk reprice is not available for your account yet.",
  "pricing.features.bulkRepriceIngestion.ui.bulkRepricePage.unchanged": "Unchanged",
  "pricing.features.bulkRepriceIngestion.ui.bulkRepricePage.unconfirmed": "Not confirmed",
  "pricing.features.bulkRepriceIngestion.ui.bulkRepricePage.unconfirmed.check":
    "We couldn't confirm the price for some rows. Check those listings before you upload them again. The results file shows which rows.",
  "pricing.features.bulkRepriceIngestion.ui.bulkRepricePage.upload": "Upload CSV",
  "pricing.features.bulkRepriceIngestion.ui.bulkRepricePage.upload.a.csv":
    "Upload a CSV of seller SKUs or listing IDs with new prices. Unchanged rows are skipped automatically.",
  "pricing.features.bulkRepriceIngestion.ui.bulkRepricePage.upload.description":
    "Columns: sellerSku, listingId, newPrice. Provide either a sellerSku or a listingId per row.",
  "pricing.routes.marketplace.bulkReprice.action.failed": "Bulk reprice action failed.",
  "pricing.routes.marketplace.bulkReprice.bulk.reprice.marketplace": "Bulk Reprice | Marketplace",
  "pricing.routes.marketplace.bulkReprice.unknown.action": "Unknown bulk reprice action.",
  "pricing.routes.marketplace.bulkReprice.upload.a.csv.to.reprice":
    "Upload a CSV to reprice many listings at once. Unchanged prices are skipped automatically.",
} as const;
