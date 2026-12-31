//! What a sale of some amount costs an account: `POST /resolutions/preview`, and the example a new
//! schedule is answered with. `resolutions/api/runtime.ts`.

use chase_sets_api_mounts::{Acting, Answer, Caller, money};
use chase_sets_commercial_terms_listing_terms as listing;
use chase_sets_event_store::{Pool, now};
use chase_sets_policy_documents::{Stop, body::Fields};
use serde_json::{Value, json};

/// `POST /resolutions/preview`. A listing and an order cost the same.
pub async fn answer(
    db: &Pool,
    body: &Value,
    caller: &Caller,
    acting: &Acting,
) -> Result<Answer, Stop> {
    let body = Fields::of(body, "scope")?;
    let named = body.get("accountId").filter(|named| !named.is_null());
    let account = match named {
        Some(_) if acting.is_platform_admin() => body.text("accountId")?,
        _ => caller.account_id.clone(),
    };
    let amount = body.text("amount")?;
    let at = body.get("effectiveAt").and_then(Value::as_str);
    let at = at.map_or_else(now, str::to_owned);
    resolve(db, &account, &amount, &at).await.map(Answer::ok)
}

/// `resolveTerms`, of an account Commercial Terms has.
pub async fn resolve(db: &Pool, account: &str, amount: &str, at: &str) -> Result<Value, Stop> {
    let terms = listing::resolve(db, None, account, amount, at).await?;
    Ok(json!({
        "accountId": account,
        "accountType": terms.account_type,
        "basisAmount": money::amount(terms.cost.amount),
        "marketplaceSalesFeeUnitAmount": money::amount(terms.cost.fee),
        "sellerNetUnitAmount": money::amount(terms.cost.net),
        "marketplaceSalesFeePercentageBps": terms.fees.share,
        "marketplaceSalesFeeFixedAmount": terms.fees.fixed,
        "marketplaceSalesFeeCapAmount": terms.fees.cap,
        "shippingAllowancePercentageBps": terms.fees.shipping,
        "scheduleId": terms.schedule,
        "agreementId": terms.agreement,
        "resolvedAt": at,
    }))
}
