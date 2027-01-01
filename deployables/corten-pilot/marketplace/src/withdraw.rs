//! Withdraw: asks for all unspent prepaid money back on the original payment methods,
//! one refund per payment, and shows where each refund stands.
//!
//! Settlement says which payments the balance holds and what can be refunded, page by page at one
//! version of the wallet. When they cannot all be read, nothing is sent. Payments makes each refund,
//! and Settlement sets its money aside first, so neither this page nor two of them at once can refund
//! more than is unspent.
//!
//! A refund's id comes from the form's attempt and the payment, so a form sent twice asks for the same
//! refunds. A refund Payments recorded and never took further is asked for again under its own id and
//! amount instead of beside it.
//!
//! The page says what is recorded and promises no more: money is called back in the balance only once
//! Settlement put it there, and what nobody can tell is on hold.
//!
//! | Route | Answers |
//! |---|---|
//! | `GET /account/desk/money/withdraw` | what can be withdrawn, and the payments and refunds so far |
//! | `POST /account/desk/money/withdraw` | asks for the refunds, then the page with what became of each |
use std::{
    collections::HashMap,
    time::{Duration, Instant, SystemTime},
};

use corten::{
    http::{HeaderMap, StatusCode},
    prelude::*,
};
use platform::money::cents;
use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::{
    add_funds::{denied, text},
    api::{ApiError, Funding, FundingCalls as _, PrepaidLot, PrepaidLots},
    app::{Shared, read_failed, url},
    auth::{Funder, Viewer},
    clock::Clock,
    recovery::{attempt_text, valid_attempt},
    text::Pilot,
    views::{self, Layout},
};

/// How long the form keeps starting refunds. Each may then take as long as Payments' own time limit.
const START_FOR: Duration = Duration::from_secs(20);
/// Time for the reads before, the last refund started and the reads after.
pub const DEADLINE: Duration = Duration::from_secs(90);
/// How many payments the page lists.
const LISTED: usize = 100;
/// How many payments too old for Payments' list are read one by one, for refunds still on hold.
const OLDER: usize = 20;

/// Withdraw's form: the whole amount the page offered, and its attempt.
#[derive(Clone, Debug, Default, Fields)]
#[serde(default)]
pub struct WithdrawInput {
    pub amount: String,
    pub attempt: Option<SubmitKey>,
}

/// Where a refund stands.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Stage {
    InProgress,
    /// The processor took it. When it reaches the person is not ours to say.
    Submitted,
    /// It did not go through, and Settlement put the money back.
    Returned,
    /// Nobody can tell yet, so the money stays on hold.
    Checking,
}

impl Stage {
    /// Whether it still holds its money.
    fn open(self) -> bool {
        matches!(self, Stage::InProgress | Stage::Checking)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Refund {
    pub id: String,
    pub amount: String,
    pub stage: Stage,
}

/// A payment the balance holds.
#[derive(Clone, Debug, Serialize)]
pub struct Row {
    pub lot: PrepaidLot,
    pub refund_before: Option<String>,
    pub too_late: bool,
    /// Every refund that still holds money, then the last one that ended.
    pub refunds: Vec<Refund>,
    /// Why the refund just asked for was refused.
    pub refused: Option<String>,
}

/// What became of the form.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Said {
    /// What can be withdrawn is not what the form showed. Nothing was sent.
    Changed,
    /// The payments could not all be read. Nothing was sent.
    Incomplete,
    Asked(Asked),
}

/// The refunds a form asked for.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct Asked {
    /// Together, in cents.
    pub requested: i64,
    pub refused: usize,
    /// One was recorded and has already ended, or nobody can tell yet whether the processor took it.
    pub unsettled: bool,
    /// One got no answer, so no more were asked for.
    pub unanswered: bool,
    /// There was no time to ask for all of them.
    pub more: bool,
}

/// The page.
#[derive(Serialize, ToJson)]
pub struct WithdrawScreen {
    /// What can be withdrawn now, in cents; `None` when the payments could not all be read.
    pub refundable: Option<i64>,
    /// What is left of every payment, money on hold included, in cents.
    pub left: i64,
    /// The payments to show, and how many there are.
    pub rows: Vec<Row>,
    pub count: usize,
    pub said: Option<Said>,
}

impl WithdrawScreen {
    /// Whether a refund still holds money, so there is something to look at again.
    pub fn waiting(&self) -> bool {
        self.rows.iter().any(|row| row.refunds.iter().any(|refund| refund.stage.open()))
    }
}

/// The refund this attempt asks of a payment: the same one however often the form is sent.
fn refund_id(attempt: &str, funding: &str) -> String {
    let digest = Sha256::digest(format!("prepaid-withdraw:{}:{funding}", attempt.to_ascii_lowercase()));
    let bytes: [u8; 16] = digest[..16].try_into().expect("a SHA-256 digest is 32 bytes");
    format!("wfr_{}", ulid::Ulid::from_bytes(bytes))
}

/// A refund as the page says it, from Settlement's record and, while its money is on hold, Payments'.
fn stage(settlement: &str, payments: Option<&str>) -> Stage {
    match (settlement, payments) {
        ("committed", _) => Stage::Submitted,
        ("released" | "credited", _) => Stage::Returned,
        ("active", Some("intent" | "reserved" | "pending" | "success-awaiting-commit")) => Stage::InProgress,
        _ => Stage::Checking,
    }
}

/// The payments to show: those with a refund that is open or was just refused, then the newest.
fn rows(lots: Vec<PrepaidLot>, fundings: &[Funding], mut refused: HashMap<String, String>) -> Vec<Row> {
    let mut recorded: HashMap<&str, HashMap<&str, &str>> = HashMap::new();
    for funding in fundings {
        let refunds = funding.refunds.iter().map(|refund| (refund.refund_id.as_str(), refund.status.as_str())).collect();
        recorded.insert(&funding.funding_id, refunds);
    }
    let mut rows: Vec<Row> = lots
        .into_iter()
        .map(|lot| {
            let payments = recorded.get(lot.funding_id.as_str());
            let mut held: Vec<_> = lot.refunds.iter().collect();
            held.sort_by(|a, b| b.reserved_at.cmp(&a.reserved_at));
            let said = held.into_iter().map(|refund| Refund {
                id: refund.refund_id.clone(),
                amount: refund.amount.clone(),
                stage: stage(&refund.status, payments.and_then(|refunds| refunds.get(refund.refund_id.as_str()).copied())),
            });
            let (mut refunds, ended): (Vec<Refund>, Vec<Refund>) = said.partition(|refund| refund.stage.open());
            // Recorded by Payments, with no money set aside for it yet. It goes on by itself.
            let recorded = fundings.iter().filter(|funding| funding.funding_id == lot.funding_id).flat_map(|f| &f.refunds);
            refunds.extend(
                recorded
                    .filter(|refund| {
                        refund.status == "intent" && lot.refunds.iter().all(|held| held.refund_id != refund.refund_id)
                    })
                    .map(|refund| Refund {
                        id: refund.refund_id.clone(),
                        amount: refund.amount.clone(),
                        stage: Stage::InProgress,
                    }),
            );
            refunds.extend(ended.into_iter().take(1));
            let refused = refused.remove(&lot.funding_id);
            let refund_before = fundings
                .iter()
                .find(|f| f.funding_id == lot.funding_id)
                .and_then(|f| f.refund_before.clone())
                .filter(|_| cents(&lot.remaining_amount).is_some_and(|n| n > 0));
            let too_late = refund_before
                .as_deref()
                .and_then(corten::i18n::parse_timestamp)
                .is_some_and(|before| before <= SystemTime::now());
            let refund_before = refund_before.filter(|_| cents(&lot.refundable_amount).is_some_and(|n| n > 0));
            Row { lot, refunds, refused, refund_before, too_late }
        })
        .collect();
    let first = |row: &Row| row.refused.is_some() || row.refunds.iter().any(|refund| refund.stage.open());
    rows.sort_by(|a, b| {
        first(b)
            .cmp(&first(a))
            .then_with(|| (b.too_late || b.refund_before.is_some()).cmp(&(a.too_late || a.refund_before.is_some())))
            .then_with(|| b.lot.captured_at.cmp(&a.lot.captured_at))
    });
    rows.truncate(LISTED);
    rows
}

pub(crate) async fn page(
    req: Req,
    Caller(Funder(viewer)): Caller<Funder>,
    State(config): State<Shared>,
    headers: HeaderMap,
) -> HtmlResult {
    let held = match config.platform.caller(&headers, config.proto, None).prepaid_lots().await {
        Ok(held) => held,
        Err(error) => return read_failed(&req, Some(&viewer), error, None),
    };
    render(&req, &viewer, &config, &headers, held, None, HashMap::new()).await
}

/// The newest payments, then any older payments that can affect the offer, and older open refunds.
async fn recorded(config: &Shared, headers: &HeaderMap, lots: &[PrepaidLot]) -> Vec<Funding> {
    use futures_util::StreamExt as _;
    let caller = config.platform.caller(headers, config.proto, None);
    let mut fundings = match caller.fundings().await {
        Ok(fundings) => fundings,
        Err(error) => {
            tracing::warn!("the funding deadlines and refunds could not be read from Payments: {error}");
            return Vec::new();
        }
    };
    let held = |lot: &&PrepaidLot| lot.refunds.iter().any(|refund| refund.status == "active");
    let older = |lot: &&PrepaidLot| fundings.iter().all(|funding| funding.funding_id != lot.funding_id);
    let needed = |lot: &&PrepaidLot| cents(&lot.refundable_amount).is_some_and(|amount| amount > 0);
    let older: Vec<_> = lots
        .iter()
        .filter(older)
        .filter(needed)
        .chain(lots.iter().filter(older).filter(|lot| !needed(lot)).filter(held).take(OLDER))
        .map(|lot| lot.funding_id.clone())
        .collect();
    let caller = &caller;
    let mut reads = futures_util::stream::iter(older).map(|id| async move { caller.funding(&id).await }).buffer_unordered(5);
    while let Some(answer) = reads.next().await {
        match answer {
            Ok(funding) => fundings.extend(funding),
            Err(error) => {
                tracing::warn!("a payment's deadline and refunds could not be read from Payments: {error}");
                break;
            }
        }
    }
    fundings
}

/// Settlement limits the total for debt; Payments limits individual bank refunds by time.
/// Intersect the limits rather than subtracting unavailable money twice. A missing read cannot
/// be treated as a card, which would offer money without knowing whether it can be returned.
fn apply_deadlines(held: &mut PrepaidLots, fundings: &[Funding], now: SystemTime) -> Option<i64> {
    let by_id: HashMap<_, _> = fundings.iter().map(|funding| (funding.funding_id.as_str(), funding)).collect();
    let mut eligible = 0_i64;
    for lot in &mut held.lots {
        let amount = cents(&lot.refundable_amount)?;
        if amount <= 0 {
            continue;
        }
        let funding = by_id.get(lot.funding_id.as_str())?;
        if funding.payment_method_category.as_deref() == Some("bank-account") {
            let before = corten::i18n::parse_timestamp(funding.refund_before.as_deref()?)?;
            if before <= now {
                lot.refundable_amount = text(0);
                continue;
            }
        }
        eligible = eligible.checked_add(amount)?;
    }
    Some(held.refundable.min(eligible))
}

/// The page for the payments just read; `refused` is why each payment's refund was, by payment.
async fn render(
    req: &Req,
    viewer: &Viewer,
    config: &Shared,
    headers: &HeaderMap,
    mut held: Option<PrepaidLots>,
    said: Option<Said>,
    refused: HashMap<String, String>,
) -> HtmlResult {
    let p: Pilot = req.t();
    let fundings = match &held {
        Some(held) if !held.lots.is_empty() => recorded(config, headers, &held.lots).await,
        _ => Vec::new(),
    };
    let refundable = held.as_mut().and_then(|held| apply_deadlines(held, &fundings, SystemTime::now()));
    let lots = held.map(|held| held.lots).unwrap_or_default();
    let screen = WithdrawScreen {
        refundable,
        left: lots.iter().filter_map(|lot| cents(&lot.remaining_amount)).sum(),
        count: lots.len(),
        rows: rows(lots, &fundings, refused),
        said,
    };
    let view = html! { <views::WithdrawPage p={p} clock={Clock::of(req)} screen={&screen} /> };
    let head = html! { <meta name="robots" content="noindex"> };
    let page = html! { <Layout req={req} viewer={Some(viewer)} title={p.withdraw_title()} head={head}>{view}</Layout> };
    match &screen.said {
        None => req.screen(&screen, page),
        Some(Said::Changed | Said::Incomplete) => req.page_with_status(StatusCode::CONFLICT, page),
        Some(Said::Asked(_)) => req.page_with_status(StatusCode::OK, page),
    }
}

/// Why Payments refused a refund, in the page's words.
fn why(p: Pilot, error: &ApiError) -> &'static str {
    match error.code() {
        Some("funding_not_refundable") => p.withdraw_not_refundable(),
        Some("funding_bank_refund_expired") => p.withdraw_bank_expired(),
        _ => p.withdraw_not_available(),
    }
}

/// Withdraw: asks for each payment's refund in turn, up to what Settlement says can be refunded.
pub(crate) async fn ask(
    req: Req,
    Caller(Funder(viewer)): Caller<Funder>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Form(input): Form<WithdrawInput>,
) -> HtmlResult {
    let (p, attempt): (Pilot, &str) = (req.t(), attempt_text(&input.attempt));
    let agreed = cents(&input.amount).filter(|cents| *cents > 0);
    let Some(agreed) = agreed.filter(|_| valid_attempt(attempt)) else { return req.redirect(&url::Withdraw) };
    let caller = config.platform.caller(&headers, config.proto, None);
    let mut held = match caller.prepaid_lots().await {
        Ok(Some(held)) => held,
        Ok(None) => return render(&req, &viewer, &config, &headers, None, Some(Said::Incomplete), HashMap::new()).await,
        Err(error) => return read_failed(&req, Some(&viewer), error, None),
    };
    // The same form again: its refunds are on the page.
    if held.lots.iter().any(|lot| {
        let mine = refund_id(attempt, &lot.funding_id);
        lot.refunds.iter().any(|refund| refund.refund_id == mine)
    }) {
        return req.redirect(&url::Withdraw);
    }
    let fundings = recorded(&config, &headers, &held.lots).await;
    let Some(refundable) = apply_deadlines(&mut held, &fundings, SystemTime::now()) else {
        return render(&req, &viewer, &config, &headers, None, Some(Said::Incomplete), HashMap::new()).await;
    };
    if refundable != agreed {
        return render(&req, &viewer, &config, &headers, Some(held), Some(Said::Changed), HashMap::new()).await;
    }
    let (started, mut left) = (Instant::now(), refundable);
    let (mut asked, mut refused) = (Asked::default(), HashMap::new());
    for lot in &held.lots {
        let most = cents(&lot.refundable_amount).unwrap_or_default().min(left);
        if most <= 0 {
            continue;
        }
        if started.elapsed() >= START_FOR {
            asked.more = true;
            break;
        }
        // One Payments recorded and never took further goes on, instead of a second beside it.
        let open = match caller.funding(&lot.funding_id).await {
            Ok(funding) => funding.and_then(|funding| funding.refunds.into_iter().find(|refund| refund.status == "intent")),
            Err(error) if denied(&error) => return read_failed(&req, Some(&viewer), error, None),
            Err(error) => {
                tracing::warn!("a card payment's refunds could not be read, so none was asked for: {error}");
                asked.unanswered = true;
                break;
            }
        };
        let (id, amount) =
            open.map_or_else(|| (refund_id(attempt, &lot.funding_id), text(most)), |refund| (refund.refund_id, refund.amount));
        match caller.refund_funding(&lot.funding_id, &id, &amount).await {
            Ok(status) => {
                let amount = cents(&amount).unwrap_or(most);
                asked.requested += amount;
                asked.unsettled |= !matches!(status.as_str(), "pending" | "success-awaiting-commit" | "committed");
                // Money Settlement already held for it is not part of what can be refunded.
                if lot.refunds.iter().all(|held| held.refund_id != id) {
                    left = (left - amount).max(0);
                }
            }
            Err(error) if denied(&error) => return read_failed(&req, Some(&viewer), error, None),
            Err(error) if matches!(error.status(), Some(StatusCode::BAD_REQUEST | StatusCode::CONFLICT)) => {
                tracing::info!("a refund to a card was refused: {error}");
                asked.refused += 1;
                refused.insert(lot.funding_id.clone(), why(p, &error).to_owned());
            }
            Err(error) => {
                tracing::warn!("a refund to a card got no clear answer: {error}");
                asked.unanswered = true;
                break;
            }
        }
    }
    let held = match caller.prepaid_lots().await {
        Ok(held) => held,
        Err(error) => return read_failed(&req, Some(&viewer), error, None),
    };
    render(&req, &viewer, &config, &headers, held, Some(Said::Asked(asked)), refused).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::{FundingRefund, PrepaidRefund};

    #[test]
    fn a_refund_has_one_id_for_an_attempt_and_a_payment() {
        let (one, two) = ("123e4567-e89b-42d3-a456-426614174000", "123e4567-e89b-42d3-a456-426614174001");
        let id = refund_id(one, "wfp_1");
        assert_eq!(id, refund_id(&one.to_ascii_uppercase(), "wfp_1"));
        assert_ne!(id, refund_id(one, "wfp_2"));
        assert_ne!(id, refund_id(two, "wfp_1"));
        let ulid = id.strip_prefix("wfr_").expect("a refund id");
        assert_eq!(ulid::Ulid::from_string(ulid).map(|ulid| ulid.to_string()).as_deref(), Ok(ulid));
    }

    #[test]
    fn money_is_called_back_in_the_balance_only_once_settlement_says_so() {
        for payments in
            ["released", "credited", "refused", "failure-awaiting-release", "failure-awaiting-credit", "unknown", "new"]
        {
            assert_eq!(stage("active", Some(payments)), Stage::Checking, "{payments}");
        }
        for payments in ["intent", "reserved", "pending", "success-awaiting-commit"] {
            assert_eq!(stage("active", Some(payments)), Stage::InProgress, "{payments}");
        }
        assert_eq!(stage("active", None), Stage::Checking);
        assert_eq!(stage("something-new", Some("pending")), Stage::Checking);
        for payments in [None, Some("pending"), Some("committed")] {
            assert_eq!(stage("committed", payments), Stage::Submitted);
            assert_eq!(stage("released", payments), Stage::Returned);
            assert_eq!(stage("credited", payments), Stage::Returned);
        }
    }

    #[test]
    fn a_payment_with_an_open_refund_is_listed_however_old_it_is() {
        let lot = |n: usize, refunds: &[(&str, &str)]| PrepaidLot {
            funding_id: format!("wfp_{n:03}"),
            captured_at: format!("2026-12-24T10:00:00.{n:03}Z"),
            refunds: refunds
                .iter()
                .map(|(id, status)| PrepaidRefund {
                    refund_id: (*id).into(),
                    status: (*status).into(),
                    reserved_at: (*id).into(),
                    ..PrepaidRefund::default()
                })
                .collect(),
            ..PrepaidLot::default()
        };
        let mut lots: Vec<_> = (2..130).map(|n| lot(n, &[])).collect();
        lots.insert(0, lot(0, &[("wfr_1", "released"), ("wfr_2", "active"), ("wfr_3", "credited"), ("wfr_4", "active")]));
        lots.insert(1, lot(1, &[]));
        let funding = Funding {
            funding_id: "wfp_000".into(),
            refunds: vec![FundingRefund { refund_id: "wfr_4".into(), status: "pending".into(), ..FundingRefund::default() }],
            ..Funding::default()
        };
        let rows = rows(lots, &[funding], HashMap::from([("wfp_001".to_owned(), "no".to_owned())]));
        assert_eq!(rows.len(), LISTED);
        let ids: Vec<_> = rows.iter().take(3).map(|row| row.lot.funding_id.as_str()).collect();
        assert_eq!(ids, ["wfp_001", "wfp_000", "wfp_129"]);
        let refunds: Vec<_> = rows[1].refunds.iter().map(|refund| (refund.id.as_str(), refund.stage)).collect();
        assert_eq!(refunds, [("wfr_4", Stage::InProgress), ("wfr_2", Stage::Checking), ("wfr_3", Stage::Returned)]);
    }
}
