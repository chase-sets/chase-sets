//! The changes to schedules and agreements: `schedules/api`, `agreements/api` and
//! `commitWindowedPolicyDocument`. A document is stored together with when it holds, on a stream that all
//! documents of its policy share, so that no two of them are ever in force at one time.

use crate::{
    NAME, agreements, body,
    changes::{checked_policy, stored},
    preview, schedules,
};
use chase_sets_api_mounts::{Answer, Caller, Failed, money};
use chase_sets_commercial_terms_listing_terms::{account_id, agreement_policy, not_available};
use chase_sets_event_store::{NewEvent, Pool, Stored, Type, create_id, now};
use chase_sets_policy_documents::{
    Change, Document, Maker, Stop,
    body::{Fields, Window},
    found, history,
    instant::instant,
    missing, overlap, status, unknown,
};
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use http::StatusCode;
use serde_json::{Map, Value, json};

/// How often a change is decided again because another writer was first.
const ATTEMPTS: usize = 5;
const RECORDED: &str = "commercial-terms.policy-window.recorded";
pub const NO_ACCOUNT_TYPE: &str = "Account type must be personal, business, or enterprise.";

const TYPE: &str = "\
SELECT value->>'accountType' FROM platform_policy_documents \
WHERE document_id = $1 AND policy_key LIKE 'commercial-terms.schedule.%'";
const ACCOUNT: &str = "\
SELECT value->>'accountId' FROM platform_policy_documents \
WHERE document_id = $1 AND policy_key LIKE 'commercial-terms.agreement.%'";
const KNOWN: &str = "\
SELECT account_id FROM commercial_terms_account_pages WHERE account_id = $1 LIMIT 1";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Kind {
    Schedule,
    Agreement,
}

impl Kind {
    fn stream(self, id: &str) -> String {
        match self {
            Self::Schedule => format!("commercial-terms.schedule-{id}"),
            Self::Agreement => format!("commercial-terms.agreement-{id}"),
        }
    }

    const fn schema(self) -> &'static str {
        match self {
            Self::Schedule => {
                "{ label, accountType, marketplaceSalesFeePercentageBps, marketplaceSalesFeeFixedAmount, shippingAllowancePercentageBps }"
            }
            Self::Agreement => {
                "{ label, accountId, marketplaceSalesFeePercentageBps, marketplaceSalesFeeFixedAmount, shippingAllowancePercentageBps }"
            }
        }
    }

    pub const fn overlaps(self) -> &'static str {
        match self {
            Self::Schedule => {
                "Another active schedule already covers this account type on some of these dates. Change the dates, or end that schedule first."
            }
            Self::Agreement => {
                "Another active agreement already covers this account on some of these dates. Change the dates, or end that agreement first."
            }
        }
    }
}

/// What a schedule or an agreement says.
struct Terms {
    label: String,
    share: i64,
    fixed: String,
    /// None for an agreement that leaves it to the schedule.
    shipping: Option<i64>,
    is_active: bool,
    window: Window,
}

impl Terms {
    fn read(kind: Kind, body: &Value) -> Result<Self, Stop> {
        const SHIPPING: &str = "Shipping allowance percentage";
        let body = Fields::of(body, "effectiveFrom")?;
        let window = body::window(body)?;
        let label = body::label(&body.text("label")?)?;
        let share = body.number("marketplaceSalesFeePercentageBps")?;
        let share = body::share(share, "Marketplace sales fee percentage")?;
        let fixed = body.text("marketplaceSalesFeeFixedAmount")?;
        let fixed = body::amount(&fixed, "Marketplace sales fee fixed amount")?;
        let shipping = "shippingAllowancePercentageBps";
        let shipping = match (kind, body.get(shipping)) {
            (Kind::Schedule, _) => Some(body.number(shipping)?),
            (_, None | Some(Value::Null)) => None,
            (_, Some(Value::Number(_))) => Some(body.number(shipping)?),
            (_, Some(Value::String(text))) if !js::trim(text).is_empty() => {
                Some(body.number(shipping)?)
            }
            _ => Some(f64::NAN),
        };
        let shipping = shipping.map(|shipping| body::share(shipping, SHIPPING));
        Ok(Self {
            label,
            share,
            fixed: money::amount(fixed),
            shipping: shipping.transpose()?,
            is_active: body::is_active(&body.text("status")?)?,
            window,
        })
    }

    /// `of` names whose terms they are.
    fn value(&self, kind: Kind, of: &str) -> Value {
        let whose = match kind {
            Kind::Schedule => "accountType",
            Kind::Agreement => "accountId",
        };
        let mut value = Map::new();
        value.insert("label".into(), self.label.as_str().into());
        value.insert(whose.into(), of.into());
        value.insert("marketplaceSalesFeePercentageBps".into(), self.share.into());
        value.insert(
            "marketplaceSalesFeeFixedAmount".into(),
            self.fixed.as_str().into(),
        );
        if let Some(shipping) = self.shipping {
            value.insert("shippingAllowancePercentageBps".into(), shipping.into());
        }
        value.into()
    }
}

fn is_account_type(text: &str) -> bool {
    ["personal", "business", "enterprise"].contains(&text)
}

/// An account that Commercial Terms knows, by its id as it is stored.
async fn known(db: &Pool, account: &str) -> Result<(), Stop> {
    match found(db, KNOWN, &[(&account, Type::TEXT)]).await? {
        Some(_) => Ok(()),
        None => Err(not_available(account)),
    }
}

/// `POST /schedules` and `POST /agreements`
pub async fn create(
    db: &Pool,
    kind: Kind,
    body: &Value,
    caller: &Caller,
    maker: &Maker,
) -> Result<Answer, Stop> {
    let terms = Terms::read(kind, body)?;
    let fields = Fields::of(body, "effectiveFrom")?;
    let (prefix, of, policy) = match kind {
        Kind::Schedule => {
            let of = fields.text("accountType")?;
            if !is_account_type(&of) {
                return Err(Stop::refused(NO_ACCOUNT_TYPE));
            }
            let policy = format!("commercial-terms.schedule.{of}");
            ("cts", of, policy)
        }
        Kind::Agreement => {
            let of = account_id(&fields.text("accountId")?)?.to_owned();
            known(db, &of).await?;
            let policy = checked_policy(agreement_policy(&of)?)?;
            ("cag", of, policy)
        }
    };
    let id = create_id(prefix);
    let made = Document::new(id.clone(), &policy, NAME, kind.schema());
    let value = terms.value(kind, &of);
    let version = store(db, kind, (&id, &policy), Some(&made), &terms, &value, maker).await?;
    let mut told = json!({ "id": id, "version": version });
    if kind == Kind::Schedule {
        let amount = fields.get("previewAmount").and_then(Value::as_str);
        told["preview"] = match amount.filter(|amount| !js::trim(amount).is_empty()) {
            Some(amount) => preview::resolve(db, &caller.account_id, amount, &now())
                .await
                .unwrap_or_default(),
            None => Value::Null,
        };
    }
    Ok(Answer::new(StatusCode::CREATED, told))
}

/// `PUT /schedules/{id}` and `PUT /agreements/{id}`
pub async fn revise(
    db: &Pool,
    kind: Kind,
    id: &str,
    body: &Value,
    maker: &Maker,
) -> Result<Answer, Stop> {
    let terms = Terms::read(kind, body)?;
    let (sql, missing) = match kind {
        Kind::Schedule => (TYPE, schedules::NOT_FOUND),
        Kind::Agreement => (ACCOUNT, agreements::NOT_FOUND),
    };
    let of = found(db, sql, &[(&id, Type::TEXT)]).await?;
    let of = of.ok_or_else(|| Stop::refused(missing))?;
    let of = of.unwrap_or_else(|| "null".into());
    let policy = match kind {
        Kind::Schedule if is_account_type(&of) => format!("commercial-terms.schedule.{of}"),
        Kind::Schedule => return Err(Stop::refused("Schedule policy value must be an object.")),
        Kind::Agreement => {
            known(db, &of).await?;
            checked_policy(agreement_policy(&of)?)?
        }
    };
    let value = terms.value(kind, &of);
    let version = store(db, kind, (id, &policy), None, &terms, &value, maker).await?;
    Ok(Answer::ok(json!({ "id": id, "version": version })))
}

/// Stores a document that is `made`, or a change to the one there is, and answers its version.
async fn store(
    db: &Pool,
    kind: Kind,
    (id, policy): (&str, &str),
    made: Option<&Document>,
    terms: &Terms,
    value: &Value,
    maker: &Maker,
) -> Result<i64, Stop> {
    let stream = kind.stream(id);
    let shared = format!("commercial-terms.policy-window-{policy}");
    let mut attempt = 1;
    loop {
        let own = history(db, &stream).await?;
        let others = history(db, &shared).await?;
        if terms.is_active {
            let but = made.is_none().then_some(id);
            if overlap(db, policy, &terms.window, but).await?.is_some() {
                return Err(Stop::refused(kind.overlaps()));
            }
        }
        let held;
        let document = match made {
            Some(made) => made,
            None => {
                held = stored(&own)?;
                if held.policy != policy {
                    return Err(missing());
                }
                &held
            }
        };
        let change = Change {
            is_active: terms.is_active,
            window: &terms.window,
            value,
        };
        let event = maker.document(document, &change);
        if terms.is_active && meets_another(&others, id, &terms.window)? {
            return Err(Stop::refused(kind.overlaps()));
        }
        let held = NewEvent {
            kind: RECORDED,
            payload: json!({
                "documentId": id,
                "status": status(terms.is_active),
                "effectiveFrom": terms.window.from,
                "effectiveUntil": terms.window.until,
            }),
            metadata: Value::Null,
        };
        let events = [
            (shared.as_str(), others.len(), held),
            (stream.as_str(), own.len(), event),
        ];
        match maker.append(db, NAME, &events).await {
            Ok(()) => return Ok(own.len() as i64 + 1),
            Err(Stop::Overtaken) if attempt < ATTEMPTS => attempt += 1,
            Err(stop) => return Err(stop),
        }
    }
}

/// Whether another document of the policy, as the last thing said of it has it, is in force at a time
/// this one would be: `decideCommercialTermsPolicyWindow`.
fn meets_another(others: &[Stored], id: &str, window: &Window) -> Result<bool, Failed> {
    let mut last: Vec<(&str, &Value)> = Vec::new();
    for event in others {
        let of = event.payload["documentId"].as_str().ok_or_else(unknown)?;
        match last.iter_mut().find(|(known, _)| *known == of) {
            Some(known) => known.1 = &event.payload,
            None => last.push((of, &event.payload)),
        }
    }
    for (of, held) in last {
        if of == id || held["status"] != "active" {
            continue;
        }
        let begins = moment(&held["effectiveFrom"])?;
        let ends = match &held["effectiveUntil"] {
            Value::Null => None,
            until => Some(moment(until)?),
        };
        if window.meets(begins, ends) {
            return Ok(true);
        }
    }
    Ok(false)
}

/// A time as an event has it. Those from before are in one of the forms of the database.
fn moment(stored: &Value) -> Result<i64, Failed> {
    let text = stored.as_str().ok_or_else(unknown)?;
    instant(text)
        .or(match time::parse(text) {
            Parsed::Ms(at) => Some(at),
            _ => None,
        })
        .ok_or_else(unknown)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::changes::tests::event;

    fn body(change: Value) -> Value {
        let mut body = json!({
            "label": " Fees ",
            "marketplaceSalesFeePercentageBps": "850",
            "marketplaceSalesFeeFixedAmount": 0.1,
            "shippingAllowancePercentageBps": 500,
            "status": "active",
            "effectiveFrom": "2026-01-01",
        });
        for (name, value) in change.as_object().unwrap() {
            body[name] = value.clone();
        }
        body
    }

    #[test]
    fn terms_are_told_in_the_order_they_are_stored_in() {
        let told = |kind, change| {
            let terms = Terms::read(kind, &body(change)).unwrap();
            js::stringify(&terms.value(kind, "x"))
        };
        assert_eq!(
            told(
                Kind::Schedule,
                json!({ "shippingAllowancePercentageBps": null })
            ),
            r#"{"label":"Fees","accountType":"x","marketplaceSalesFeePercentageBps":850,"marketplaceSalesFeeFixedAmount":"0.10","shippingAllowancePercentageBps":0}"#
        );
        assert_eq!(
            told(
                Kind::Agreement,
                json!({ "shippingAllowancePercentageBps": " 7 " })
            ),
            r#"{"label":"Fees","accountId":"x","marketplaceSalesFeePercentageBps":850,"marketplaceSalesFeeFixedAmount":"0.10","shippingAllowancePercentageBps":7}"#
        );
        let none = told(
            Kind::Agreement,
            json!({ "shippingAllowancePercentageBps": null }),
        );
        assert!(!none.contains("shipping"), "{none}");
    }

    /// What is wrong is said in one order, whatever else is wrong too.
    #[test]
    fn the_first_thing_that_is_wrong_is_told() {
        let mut all = body(json!({
            "label": "",
            "marketplaceSalesFeePercentageBps": -1,
            "marketplaceSalesFeeFixedAmount": "x",
            "shippingAllowancePercentageBps": 10_001,
            "status": "",
            "effectiveFrom": "",
        }));
        for (name, right, wrong) in [
            (
                "effectiveFrom",
                json!("2026-01-01"),
                "Effective from must be an ISO timestamp.",
            ),
            ("label", json!("x"), "Label is required."),
            (
                "marketplaceSalesFeePercentageBps",
                json!(1),
                "Marketplace sales fee percentage must be zero or greater.",
            ),
            (
                "marketplaceSalesFeeFixedAmount",
                json!(1),
                "Marketplace sales fee fixed amount must be a valid decimal.",
            ),
            (
                "shippingAllowancePercentageBps",
                json!(1),
                "Shipping allowance percentage cannot exceed 10000 basis points.",
            ),
            (
                "status",
                json!("inactive"),
                "Status must be active or inactive.",
            ),
        ] {
            for kind in [Kind::Schedule, Kind::Agreement] {
                let told = Terms::read(kind, &all).err();
                assert_eq!(told, Some(Stop::refused(wrong)), "{name}");
            }
            all[name] = right;
        }
        assert!(!Terms::read(Kind::Schedule, &all).ok().unwrap().is_active);
    }

    #[test]
    fn only_a_number_or_a_text_is_the_allowance_of_an_agreement() {
        for given in [
            json!(""),
            json!(" "),
            json!(true),
            json!([]),
            json!([5]),
            json!({}),
        ] {
            let body = body(json!({ "shippingAllowancePercentageBps": given }));
            let wrong = "Shipping allowance percentage must be a whole number of basis points.";
            let told = Terms::read(Kind::Agreement, &body).err();
            assert_eq!(told, Some(Stop::refused(wrong)), "{given}");
        }
    }

    #[test]
    fn only_the_last_word_on_each_other_document_counts() {
        let held = |id: &str, status: &str, from: &str, until: Value| {
            event(
                RECORDED,
                json!({ "documentId": id, "status": status, "effectiveFrom": from, "effectiveUntil": until }),
            )
        };
        let year = json!({ "effectiveFrom": "2026-01-01", "effectiveUntil": "2027-01-01" });
        let window = body::window(Fields::of(&year, "").unwrap()).unwrap();
        let meets = |others: &[Stored]| meets_another(others, "cts_1", &window);
        let open = |id, status| held(id, status, "2020-01-01 00:00:00+00", Value::Null);
        assert_eq!(meets(&[]), Ok(false));
        assert_eq!(meets(&[open("cts_1", "active")]), Ok(false));
        assert_eq!(meets(&[open("cts_2", "active")]), Ok(true));
        assert_eq!(
            meets(&[open("cts_2", "active"), open("cts_2", "inactive")]),
            Ok(false)
        );
        let before = held(
            "cts_2",
            "active",
            "2025-01-01",
            json!("2026-01-01T00:00:00Z"),
        );
        let after = held("cts_3", "active", "2027-01-01", Value::Null);
        assert_eq!(meets(&[open("cts_2", "active"), before, after]), Ok(false));
        let odd = held("cts_2", "active", "soon", Value::Null);
        assert_eq!(meets(&[odd]), Err(unknown()));
    }
}
