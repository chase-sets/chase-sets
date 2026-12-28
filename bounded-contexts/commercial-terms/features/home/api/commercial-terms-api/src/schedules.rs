//! The fees that come with a type of account: `schedules/read-model/queries.ts` and the reads of its
//! `route.ts`.

use crate::{Listed, history, single};
use chase_sets_api_mounts::{Answer, Failed, Page, Query, rows::Bind};
use chase_sets_event_store::Pool;

pub const NOT_FOUND: &str = "Schedule not found.";

const COLUMNS: &str = "\
SELECT document_id AS schedule_id, value->>'label' AS label, value->>'accountType' AS account_type, \
    (value->>'marketplaceSalesFeePercentageBps')::integer AS marketplace_sales_fee_percentage_bps, \
    value->>'marketplaceSalesFeeFixedAmount' AS marketplace_sales_fee_fixed_amount, \
    (value->>'shippingAllowancePercentageBps')::integer AS shipping_allowance_percentage_bps, \
    status, effective_from, effective_until, created_at, updated_at";

/// The policy documents that are schedules.
const SCHEDULES: &str =
    "FROM platform_policy_documents WHERE policy_key LIKE 'commercial-terms.schedule.%'";

pub async fn page(db: &Pool, page: Page) -> Result<Listed, Failed> {
    let count = format!("SELECT COUNT(*) AS count {SCHEDULES}");
    let items = format!(
        "{COLUMNS} {SCHEDULES} \
         ORDER BY value->>'accountType' ASC, effective_from DESC, updated_at DESC, document_id DESC \
         LIMIT $1 OFFSET $2"
    );
    let binds = [Bind::Whole(page.limit), Bind::Whole(page.offset)];
    Listed::read(db, (&count, &[]), (&items, &binds)).await
}

/// `GET /schedules`
pub async fn list(db: &Pool, query: &Query) -> Result<Answer, Failed> {
    Ok(match Page::held(query, 50.0, 250.0) {
        Ok(asked) => page(db, asked).await?.answer(),
        Err(refusal) => refusal,
    })
}

/// `GET /schedules/{id}`
pub async fn detail(db: &Pool, id: &str) -> Result<Answer, Failed> {
    let schedule = format!("{COLUMNS} {SCHEDULES} AND document_id = $1");
    let history = history("document_id AS schedule_id", "value AS payload");
    single(db, &schedule, &[Bind::Text(id)], &history, NOT_FOUND).await
}
