//! The fees one account was given: `agreements/read-model/queries.ts` and the reads of its
//! `route.ts`.

use crate::{Listed, history, refused, single};
use chase_sets_api_mounts::{
    Answer, Failed, Page, Query,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use serde_json::json;

pub const NOT_FOUND: &str = "Agreement not found.";
pub const ACCOUNT_REFUSED: &str = "A valid Account ID is required.";

const COLUMNS: &str = "\
SELECT agreement.document_id AS agreement_id, agreement.value->>'accountId' AS account_id, \
    account.name AS account_name, account.display_name AS account_display_name, \
    account.account_type, agreement.value->>'label' AS label, \
    (agreement.value->>'marketplaceSalesFeePercentageBps')::integer AS marketplace_sales_fee_percentage_bps, \
    agreement.value->>'marketplaceSalesFeeFixedAmount' AS marketplace_sales_fee_fixed_amount, \
    (agreement.value->>'shippingAllowancePercentageBps')::integer AS shipping_allowance_percentage_bps, \
    agreement.status, agreement.effective_from, agreement.effective_until, agreement.created_at, \
    agreement.updated_at \
FROM platform_policy_documents AS agreement \
LEFT JOIN commercial_terms_account_pages AS account \
    ON account.account_id = agreement.value->>'accountId'";

/// The policy documents that are agreements.
const AGREEMENTS: &str = "WHERE agreement.policy_key LIKE 'commercial-terms.agreement.%'";

const ACCOUNTS: &str = "\
SELECT account_id, name AS account_name, display_name, account_type \
FROM commercial_terms_account_pages WHERE status = 'active' \
ORDER BY display_name ASC, account_id ASC LIMIT 250";

/// The agreements of one account, or of every account.
pub async fn page(db: &Pool, account: Option<&str>, page: Page) -> Result<Listed, Failed> {
    let account = account.map(Bind::Text);
    let (scope, limit, offset) = match account {
        Some(_) => (" AND agreement.value->>'accountId' = $1", "$2", "$3"),
        None => ("", "$1", "$2"),
    };
    let count = format!(
        "SELECT COUNT(*) AS count FROM platform_policy_documents AS agreement {AGREEMENTS}{scope}"
    );
    let items = format!(
        "{COLUMNS} {AGREEMENTS}{scope} \
         ORDER BY agreement.updated_at DESC, agreement.document_id DESC LIMIT {limit} OFFSET {offset}"
    );
    let mut binds: Vec<Bind<'_>> = account.into_iter().collect();
    binds.extend([Bind::Whole(page.limit), Bind::Whole(page.offset)]);
    Listed::read(db, (&count, account.as_slice()), (&items, &binds)).await
}

/// `/^acc_[A-Za-z0-9_-]+$/`
fn is_account(id: &str) -> bool {
    let plain = |byte: u8| byte.is_ascii_alphanumeric() || b"_-".contains(&byte);
    id.strip_prefix("acc_")
        .is_some_and(|rest| !rest.is_empty() && rest.bytes().all(plain))
}

/// `GET /agreements`: those of the caller's own account.
pub async fn list(db: &Pool, account: &str, query: &Query) -> Result<Answer, Failed> {
    if !is_account(account) {
        return Ok(refused(ACCOUNT_REFUSED));
    }
    Ok(match Page::held(query, 50.0, 250.0) {
        Ok(asked) => page(db, Some(account), asked).await?.answer(),
        Err(refusal) => refusal,
    })
}

/// `GET /agreements/{id}`: of any account.
pub async fn detail(db: &Pool, id: &str) -> Result<Answer, Failed> {
    let agreement = format!("{COLUMNS} {AGREEMENTS} AND agreement.document_id = $1");
    let history = history("document_id AS agreement_id", "value AS payload");
    single(db, &agreement, &[Bind::Text(id)], &history, NOT_FOUND).await
}

/// `GET /agreements/account-options`
pub async fn accounts(db: &Pool) -> Result<Answer, Failed> {
    let items = rows::all(db, ACCOUNTS, &[]).await?;
    Ok(Answer::ok(json!({ "items": items })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_account_is_named_by_plain_letters_after_its_mark() {
        for (id, is) in [
            ("acc_01H", true),
            ("acc_a-b_C", true),
            ("acc_", false),
            ("usr_1", false),
            ("acc_1\n", false),
            ("acc_\u{e9}", false),
            (" acc_1", false),
        ] {
            assert_eq!(is_account(id), is, "{id:?}");
        }
    }
}
