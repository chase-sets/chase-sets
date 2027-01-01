//! What an operator changes of the postage policies: `domain.ts`, `runtime.ts` and the changes of
//! `route.ts` in `features/postage-policies`.

use crate::{
    changes::{Fields, Maker, NO_TEXT, Stop, history, unknown},
    postage::{NOT_FOUND, POLICY, usual},
};
use chase_sets_api_mounts::{Answer, Failed, coerce, rows::unread};
use chase_sets_event_store::{NewEvent, Pool, Stored, Type, column, create_id, now};
use chase_sets_policy_documents::instant::instant;
use chase_sets_projection_runner::{
    js,
    package_plan::{self, Line, Measure, Policy},
    postgres::row::node_row,
};
use http::StatusCode;
use serde_json::{Value, json};

const CREATED: &str = "ordering.postage-policy.created";
const REVISED: &str = "ordering.postage-policy.revised";
const ACTIVATED: &str = "ordering.postage-policy.activated";
const RETIRED: &str = "ordering.postage-policy.retired";

/// `listUnretiredPostagePolicyIds`
const UNRETIRED: &str = "SELECT policy_id FROM ordering_postage_policy_pages WHERE status <> 'retired' ORDER BY policy_id";
/// How often an activation is tried when others are first.
const ATTEMPTS: usize = 5;

const OPTIONS: &[&str] = &["standard", "expedited", "priority"];
const FLAGS: &[&str] = &["rigid", "bendable", "metal", "jumbo", "irregular"];

/// Each number of a policy, what a refusal calls it, and whether it may be zero.
const NUMBERS: [(&str, &str, bool); 6] = [
    ("maxLetterUnits", "Max letter units", false),
    ("maxLetterWeightOunces", "Max letter weight", false),
    ("maxLetterThicknessInches", "Max letter thickness", false),
    (
        "maxLetterDeclaredValueAmount",
        "Max letter declared value",
        true,
    ),
    ("letterEnvelopeWeightOunces", "Letter envelope weight", true),
    (
        "parcelPackagingWeightOunces",
        "Parcel packaging weight",
        true,
    ),
];
/// Each list, what a refusal calls it, and what may be in it.
const LISTS: [(&str, &str, &[&str]); 5] = [
    (
        "parcelRequiredShippingOptions",
        "Parcel-required shipping option",
        OPTIONS,
    ),
    (
        "letterRequiredPhysicalFlags",
        "Letter-required physical flag",
        FLAGS,
    ),
    (
        "parcelRequiredPhysicalFlags",
        "Parcel-required physical flag",
        FLAGS,
    ),
    (
        "signatureRequiredShippingOptions",
        "Signature-required shipping option",
        OPTIONS,
    ),
    (
        "signatureRequiredPhysicalFlags",
        "Signature-required physical flag",
        FLAGS,
    ),
];
/// The values from which something is required.
const THRESHOLDS: [(&str, &str); 2] = [
    (
        "signatureRequiredDeclaredValueAmount",
        "Signature-required declared value",
    ),
    (
        "insuranceRequiredDeclaredValueAmount",
        "Insurance-required declared value",
    ),
];

/// What a policy is to say, before it is known whether it may: `Partial<PostagePolicy>`. None is what
/// the usual policy says.
struct Asked {
    version: Option<String>,
    numbers: [Option<f64>; 6],
    lists: [Vec<String>; 5],
    /// None inside is no such requirement.
    thresholds: [Option<Option<f64>>; 2],
}

/// `readArray`
fn listed(value: Option<&Value>) -> Result<Vec<String>, Stop> {
    match value {
        Some(Value::Array(items)) => texts(items),
        Some(Value::String(text)) => {
            let items = text.split(',').map(js::trim);
            let items = items.filter(|item| !item.is_empty()).map(str::to_owned);
            Ok(items.collect())
        }
        _ => Ok(Vec::new()),
    }
}

fn texts(items: &[Value]) -> Result<Vec<String>, Stop> {
    let texts = items.iter().map(coerce::string).collect::<Option<_>>();
    texts.ok_or_else(|| Stop::refused(NO_TEXT))
}

fn number(value: &Value) -> Result<f64, Stop> {
    coerce::number(value).ok_or_else(|| Stop::refused(NO_TEXT))
}

/// [`array::map`] for what may stop.
fn each<A, B, const N: usize>(
    items: [A; N],
    one: impl FnMut(A) -> Result<B, Stop>,
) -> Result<[B; N], Stop> {
    let made: Result<Vec<B>, Stop> = items.into_iter().map(one).collect();
    let made = made?.try_into();
    Ok(made.unwrap_or_else(|_| unreachable!("as many as were given")))
}

impl Asked {
    /// `policyPayload`
    fn read(body: Fields<'_>) -> Result<Self, Stop> {
        Ok(Self {
            version: Some(body.text("policyVersion", "")?),
            numbers: each(NUMBERS, |(field, ..)| body.number(field, 0.0).map(Some))?,
            lists: each(LISTS, |(field, ..)| listed(body.get(field)))?,
            thresholds: each(THRESHOLDS, |(field, _)| match body.get(field) {
                None => Ok(None),
                Some(Value::Null) => Ok(Some(None)),
                Some(Value::String(text)) if text.is_empty() => Ok(Some(None)),
                Some(value) => number(value).map(|value| Some(Some(value))),
            })?,
        })
    }

    /// The same of a policy that is copied.
    fn stored(payload: &Value) -> Result<Self, Stop> {
        let odd = || Stop::Failed(Failed("a stored policy is not one".into()));
        let given = |field: &str| payload.get(field).filter(|value| !value.is_null());
        Ok(Self {
            version: match given("policyVersion") {
                Some(version) => Some(version.as_str().ok_or_else(odd)?.to_owned()),
                None => None,
            },
            numbers: each(NUMBERS, |(field, ..)| given(field).map(number).transpose())?,
            lists: each(LISTS, |(field, ..)| match given(field) {
                Some(items) => texts(items.as_array().ok_or_else(odd)?),
                None => Ok(Vec::new()),
            })?,
            thresholds: each(THRESHOLDS, |(field, _)| match payload.get(field) {
                None => Ok(None),
                Some(Value::Null) => Ok(Some(None)),
                Some(value) => number(value).map(|value| Some(Some(value))),
            })?,
        })
    }

    /// `normalizePolicyPayload`
    fn payload(&self) -> Result<Value, Stop> {
        let mut payload = usual();
        if let Some(version) = &self.version {
            let version = required(version, "Policy version is required.")?;
            payload["policyVersion"] = version.into();
        }
        for ((field, name, may_be_zero), number) in NUMBERS.iter().zip(self.numbers) {
            if let Some(number) = number {
                payload[*field] = amount(number, name, *may_be_zero)?;
            }
        }
        let [signature, insurance] = self.thresholds;
        let [(signed, signed_name), (insured, insured_name)] = THRESHOLDS;
        let threshold = |payload: &mut Value, field: &str, name, asked| {
            match asked {
                Some(Some(number)) => payload[field] = amount(number, name, true)?,
                Some(None) => payload[field] = Value::Null,
                None => {}
            }
            Ok::<_, Stop>(())
        };
        for (at, ((field, name, known), items)) in LISTS.iter().zip(&self.lists).enumerate() {
            // The flags that need a signature are looked at after the value that needs one.
            if at == LISTS.len() - 1 {
                threshold(&mut payload, signed, signed_name, signature)?;
            }
            payload[*field] = options(items, name, known)?;
        }
        threshold(&mut payload, insured, insured_name, insurance)?;
        Ok(payload)
    }

    /// The policy as a plan is made with it, which looks at nothing first.
    fn policy(self) -> Policy {
        let [units, weight, thickness, value, envelope, packaging] =
            self.numbers.map(|number| number.unwrap_or(f64::NAN));
        let [
            parcel_options,
            letter_flags,
            parcel_flags,
            signature_options,
            signature_flags,
        ] = self
            .lists
            .map(|items| items.into_iter().map(Value::String).collect());
        let [signature_value, insurance_value] = self.thresholds.map(Option::flatten);
        Policy {
            max_letter_units: units,
            max_letter_weight: weight,
            max_letter_thickness: thickness,
            max_letter_value: value,
            envelope_weight: envelope,
            packaging_weight: packaging,
            version: self.version.into(),
            parcel_options,
            letter_flags,
            parcel_flags,
            signature_options,
            signature_options_named: true,
            signature_value,
            signature_flags,
            signature_flags_named: true,
            insurance_value,
        }
    }
}

/// `normalizeRequiredText`
fn required<'a>(text: &'a str, message: &str) -> Result<&'a str, Stop> {
    let text = js::trim(text);
    if text.is_empty() {
        return Err(Stop::refused(message));
    }
    Ok(text)
}

/// `normalizeNumber`
fn amount(number: f64, name: &str, may_be_zero: bool) -> Result<Value, Stop> {
    let wrong = if !number.is_finite() {
        "must be numeric."
    } else if may_be_zero && number < 0.0 {
        "must be zero or greater."
    } else if !may_be_zero && number <= 0.0 {
        "must be greater than zero."
    } else {
        return Ok(number.into());
    };
    Err(Stop::Refused(format!("{name} {wrong}")))
}

/// `normalizeOptionList`: each once.
fn options(items: &[String], name: &str, known: &[&str]) -> Result<Value, Stop> {
    let message = format!("{name} is required.");
    let mut listed: Vec<&str> = Vec::new();
    for item in items {
        let item = required(item, &message)?;
        if !listed.contains(&item) {
            listed.push(item);
        }
    }
    if listed.iter().any(|item| !known.contains(item)) {
        let message = format!("{name} includes an unsupported value.");
        return Err(Stop::Refused(message));
    }
    Ok(json!(listed))
}

/// What a policy that is made or changed is to be: the command without who asks.
struct Terms {
    label: String,
    policy: Asked,
    from: String,
    until: Option<String>,
}

/// A text that says something.
fn until(body: Fields<'_>) -> Option<String> {
    let text = body.get("effectiveUntil").and_then(Value::as_str);
    text.filter(|text| !js::trim(text).is_empty())
        .map(str::to_owned)
}

impl Terms {
    /// `policyCommandBody`
    fn read(body: &Value) -> Result<Self, Stop> {
        let body = Fields::of(body, "label")?;
        let from = body.get("effectiveFrom").and_then(Value::as_str);
        Ok(Self {
            label: body.text("label", "")?,
            policy: Asked::read(body)?,
            from: from.map_or_else(now, str::to_owned),
            until: until(body),
        })
    }

    /// The event that gives a policy these terms. `status` is there for the one that makes it, and
    /// `by` is the field that says who did.
    fn event(&self, id: &str, status: Option<&str>, by: &str, user: &str) -> Result<Value, Stop> {
        let from = required(&self.from, "Effective from is required.")?;
        let begins = instant(from)
            .ok_or_else(|| Stop::refused("Effective from must be an ISO timestamp."))?;
        let label = required(&self.label, "Policy label is required.")?;
        let policy = self.policy.payload()?;
        let until = self.until.as_deref().map(js::trim);
        if let Some(until) = until {
            let ends = instant(until)
                .ok_or_else(|| Stop::refused("Effective until must be an ISO timestamp."))?;
            if ends <= begins {
                return Err(Stop::refused(
                    "Effective until must be after effective from.",
                ));
            }
        }
        let mut data = json!({ "policyId": id, "label": label });
        if let Some(status) = status {
            data["status"] = status.into();
        }
        data["payload"] = policy;
        data["effectiveFrom"] = from.into();
        data["effectiveUntil"] = until.into();
        data[by] = js::trim(user).into();
        Ok(data)
    }
}

/// A policy as its own stream has it: `evolvePostagePolicy`.
#[derive(Debug, PartialEq)]
struct Held {
    id: String,
    status: String,
    from: Value,
    until: Value,
}

impl Held {
    fn is_retired(&self) -> bool {
        self.status == "retired"
    }

    /// `inForce`
    fn is_in_force(&self, now: i64) -> bool {
        let at = |time: &Value| time.as_str().and_then(instant);
        self.status == "active"
            && at(&self.from).is_some_and(|from| from <= now)
            && (self.until.is_null() || at(&self.until).is_some_and(|until| until > now))
    }
}

fn held(history: &[Stored]) -> Result<Option<Held>, Failed> {
    let mut held = None;
    for event in history {
        let said = |field: &str| event.payload[field].clone();
        match event.kind.as_str() {
            CREATED => {
                let id = event.payload["policyId"].as_str().ok_or_else(unknown)?;
                let status = event.payload["status"].as_str().unwrap_or_default();
                held = Some(Held {
                    id: id.to_owned(),
                    status: status.to_owned(),
                    from: said("effectiveFrom"),
                    until: said("effectiveUntil"),
                });
            }
            REVISED | ACTIVATED | RETIRED => {
                let held = held.as_mut().ok_or_else(unknown)?;
                match event.kind.as_str() {
                    ACTIVATED => held.status = "active".into(),
                    RETIRED => held.status = "retired".into(),
                    _ => {
                        held.from = said("effectiveFrom");
                        held.until = said("effectiveUntil");
                    }
                }
            }
            _ => return Err(unknown()),
        }
    }
    Ok(held)
}

/// What is done to a policy that is there.
enum Change<'a> {
    Revise(&'a Terms),
    Activate(&'a str),
    Retire(&'a str),
}

impl Change<'_> {
    /// `decidePostagePolicy` for all but a new policy.
    fn decide(&self, held: Option<Held>, user: &str) -> Result<NewEvent, Stop> {
        let (done, retired) = match self {
            Self::Revise(_) => ("revised", "Retired postage policies cannot be revised."),
            Self::Activate(_) => ("activated", "Retired postage policies cannot be activated."),
            Self::Retire(_) => ("retired", "Postage policy is already retired."),
        };
        let held = held.ok_or_else(|| {
            Stop::Refused(format!(
                "Postage policy must be created before it can be {done}."
            ))
        })?;
        if held.is_retired() {
            return Err(Stop::refused(retired));
        }
        let (id, user) = (held.id, js::trim(user));
        let (kind, payload) = match self {
            Self::Revise(terms) => (REVISED, terms.event(&id, None, "revisedByUserId", user)?),
            Self::Activate(reason) => {
                let reason = required(reason, "Activation reason is required.")?;
                let data = json!({ "policyId": id, "activatedByUserId": user, "activationReason": reason });
                (ACTIVATED, data)
            }
            Self::Retire(reason) => {
                let reason = required(reason, "Retirement reason is required.")?;
                let data =
                    json!({ "policyId": id, "retiredByUserId": user, "retirementReason": reason });
                (RETIRED, data)
            }
        };
        Ok(event(kind, payload))
    }

    /// Makes the change, and answers the version the policy then has.
    async fn make(self, db: &Pool, id: &str, maker: &Maker) -> Result<i64, Stop> {
        let stream = stream(id);
        let mut session = db.session().await?;
        let history = history(&mut session, &stream).await?;
        let event = self.decide(held(&history)?, maker.user())?;
        let version = history.len() as i64;
        let stored = maker.append(&mut session, &stream, version, &event).await?;
        maker.tell(&stored);
        Ok(version + 1)
    }
}

fn event(kind: &'static str, payload: Value) -> NewEvent {
    NewEvent {
        kind,
        payload,
        metadata: Value::Null,
    }
}

fn stream(id: &str) -> String {
    format!("ordering.postage-policy-{id}")
}

fn told(status: StatusCode, id: &str, version: i64) -> Answer {
    Answer::new(status, json!({ "id": id, "version": version }))
}

async fn make(db: &Pool, terms: &Terms, maker: &Maker) -> Result<Answer, Stop> {
    let id = create_id("opp");
    let data = terms.event(&id, Some("draft"), "createdByUserId", maker.user())?;
    let mut session = db.session().await?;
    let made = event(CREATED, data);
    let stored = maker.append(&mut session, &stream(&id), 0, &made).await?;
    maker.tell(&stored);
    Ok(told(StatusCode::CREATED, &id, 1))
}

pub async fn create(db: &Pool, body: &Value, maker: &Maker) -> Result<Answer, Stop> {
    make(db, &Terms::read(body)?, maker).await
}

pub async fn revise(db: &Pool, id: &str, body: &Value, maker: &Maker) -> Result<Answer, Stop> {
    let version = Change::Revise(&Terms::read(body)?);
    let version = version.make(db, id, maker).await?;
    Ok(told(StatusCode::OK, id, version))
}

/// A new draft that says what another policy says.
pub async fn copy(db: &Pool, id: &str, body: &Value, maker: &Maker) -> Result<Answer, Stop> {
    let body = Fields::of(body, "label")?;
    let label = body.text("label", "Rollback postage policy draft")?;
    let from = body.text("effectiveFrom", &now())?;
    let until = until(body);
    let copied = {
        let mut session = db.session().await?;
        session.query(POLICY, &[(&id, Type::TEXT)]).await?
    };
    let copied = copied.first().ok_or_else(|| Stop::refused(NOT_FOUND))?;
    let copied = node_row(copied).map_err(|_| unread())?;
    let terms = Terms {
        label,
        policy: Asked::stored(&copied["payload"])?,
        from,
        until,
    };
    make(db, &terms, maker).await
}

/// Activates a policy and retires those in force, all or nothing. Of two activations at once the later
/// one is overtaken, tries again, and retires the policy of the earlier.
pub async fn activate(db: &Pool, id: &str, body: &Value, maker: &Maker) -> Result<Answer, Stop> {
    let body = Fields::of(body, "activationReason")?;
    let reason = body.text("activationReason", "Admin activated postage policy.")?;
    let mut attempt = 1;
    loop {
        match activate_once(db, id, &reason, maker).await {
            Err(Stop::Overtaken) if attempt < ATTEMPTS => attempt += 1,
            made => return Ok(told(StatusCode::OK, id, made?)),
        }
    }
}

/// `activateOnce`. What is in force is read from the policies' own events, because their table may not
/// show the last activation yet. Every other policy that is not retired has to be as it was read here.
async fn activate_once(db: &Pool, id: &str, reason: &str, maker: &Maker) -> Result<i64, Stop> {
    let now = instant(&now()).ok_or_else(unread)?;
    let mut session = db.session().await?;
    let rows = session.query(UNRETIRED, &[]).await?;
    let others = rows.iter().map(|row| column::<&str>(row, 0));
    let others = others.filter(|other| *other != Ok(id));
    let mut policies = Vec::new();
    for policy in std::iter::once(Ok(id)).chain(others) {
        let stream = stream(policy?);
        let history = history(&mut session, &stream).await?;
        policies.push((stream, history.len() as i64, held(&history)?));
    }
    let mut policies = policies.into_iter();
    let (stream, version, held) = policies.next().ok_or_else(unread)?;
    let activated = Change::Activate(reason).decide(held, maker.user())?;
    let mut next = vec![(stream, version, vec![activated])];
    let reason = format!("Replaced by postage policy {id}.");
    for (stream, version, held) in policies {
        let replaced = held.filter(|held| held.is_in_force(now));
        let retired = replaced.map(|held| Change::Retire(&reason).decide(Some(held), maker.user()));
        next.push((stream, version, retired.transpose()?.into_iter().collect()));
    }
    next.sort_by(|(one, ..), (other, ..)| one.cmp(other));
    let next: Vec<_> = next
        .iter()
        .map(|(stream, version, events)| (&stream[..], *version, &events[..]))
        .collect();
    let stored = maker.append_all(&mut session, &next).await?;
    maker.tell(&stored);
    Ok(version + 1)
}

pub async fn retire(db: &Pool, id: &str, body: &Value, maker: &Maker) -> Result<Answer, Stop> {
    let body = Fields::of(body, "retirementReason")?;
    let reason = body.text("retirementReason", "Admin retired postage policy.")?;
    let version = Change::Retire(&reason).make(db, id, maker).await?;
    Ok(told(StatusCode::OK, id, version))
}

/// How a policy would send a number of one product: `previewBody` and `previewPolicy`.
pub fn preview(body: &Value) -> Result<Answer, Stop> {
    let given = Fields::of(body, "policy")?;
    let policy = given.get("policy");
    let policy = policy.filter(|policy| policy.is_object() || policy.is_array());
    let policy = Asked::read(policy.map_or(given, Fields))?.policy();
    let option = given.text("shippingOption", "standard")?;
    let subtotal = given.text("itemSubtotalAmount", "0")?;
    let quantity = given.number("quantity", 1.0)?;
    let flags = listed(given.get("physicalFlags"))?;
    let measure = Measure {
        length: given.number("unitLengthInches", 3.5)?,
        width: given.number("unitWidthInches", 2.5)?,
        height: given.number("unitHeightInches", 0.016)?,
        weight: given.number("unitWeightOunces", 0.05)?,
        flags: if flags.is_empty() {
            vec!["bendable".into()]
        } else {
            flags.into_iter().map(Value::String).collect()
        },
        non_stackable: false,
        version: "preview".into(),
    };
    let line = Line {
        product: "preview-product".into(),
        quantity,
        measure: Some(measure),
    };
    let subtotal = package_plan::money(&subtotal);
    let plan = package_plan::build(&option.into(), subtotal, &policy, &[line]);
    Ok(Answer::ok(json!({ "packagePlan": plan })))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn refused<T>(made: Result<T, Stop>) -> String {
        match made {
            Err(Stop::Refused(message) | Stop::Threw(message)) => message,
            Err(stop) => panic!("{stop:?}"),
            Ok(_) => panic!("not refused"),
        }
    }

    /// A body that can be a policy.
    fn body() -> Value {
        let mut body = usual();
        body["label"] = " Winter ".into();
        body["effectiveFrom"] = " 2026-01-01 ".into();
        body
    }

    fn made(body: &Value) -> Result<Value, Stop> {
        Terms::read(body)?.event("opp_1", Some("draft"), "createdByUserId", "usr_1")
    }

    #[test]
    fn a_policy_is_made_of_what_the_body_says() {
        let mut asked = body();
        asked["parcelRequiredPhysicalFlags"] = json!(" metal,jumbo, ,metal");
        asked["signatureRequiredDeclaredValueAmount"] = json!("");
        asked["maxLetterUnits"] = json!("4");
        asked["effectiveUntil"] = json!(" 2027-01-01T00:00Z ");
        let mut payload = usual();
        payload["parcelRequiredPhysicalFlags"] = json!(["metal", "jumbo"]);
        payload["signatureRequiredDeclaredValueAmount"] = Value::Null;
        payload["maxLetterUnits"] = json!(4);
        let event = json!({
            "policyId": "opp_1", "label": "Winter", "status": "draft", "payload": payload,
            "effectiveFrom": "2026-01-01", "effectiveUntil": "2027-01-01T00:00Z",
            "createdByUserId": "usr_1",
        });
        assert_eq!(js::stringify(&made(&asked).unwrap()), js::stringify(&event));
        // A threshold that is not named is the usual one, and a list is empty.
        let fields = asked.as_object_mut().unwrap();
        fields.remove("insuranceRequiredDeclaredValueAmount");
        fields.remove("parcelRequiredShippingOptions");
        let payload = made(&asked).unwrap()["payload"].take();
        assert_eq!(
            js::stringify(&payload["insuranceRequiredDeclaredValueAmount"]),
            "500"
        );
        assert_eq!(payload["parcelRequiredShippingOptions"], json!([]));
    }

    #[test]
    fn a_policy_that_cannot_be_is_refused_for_the_first_thing_wrong() {
        let mut asked = body();
        // From the last thing that is looked at to the first.
        for (field, wrong, told) in [
            (
                "effectiveUntil",
                json!("2026-01-01"),
                "Effective until must be after effective from.",
            ),
            (
                "effectiveUntil",
                json!("soon"),
                "Effective until must be an ISO timestamp.",
            ),
            (
                "insuranceRequiredDeclaredValueAmount",
                json!(-1),
                "Insurance-required declared value must be zero or greater.",
            ),
            (
                "signatureRequiredPhysicalFlags",
                json!(["foil"]),
                "Signature-required physical flag includes an unsupported value.",
            ),
            (
                "signatureRequiredDeclaredValueAmount",
                json!("x"),
                "Signature-required declared value must be numeric.",
            ),
            (
                "parcelRequiredShippingOptions",
                json!(["overnight", " "]),
                "Parcel-required shipping option is required.",
            ),
            (
                "parcelPackagingWeightOunces",
                json!(-0.5),
                "Parcel packaging weight must be zero or greater.",
            ),
            (
                "maxLetterUnits",
                json!(null),
                "Max letter units must be greater than zero.",
            ),
            ("policyVersion", json!(" "), "Policy version is required."),
            ("label", json!(null), "Policy label is required."),
            (
                "effectiveFrom",
                json!("2026-02-30"),
                "Effective from must be an ISO timestamp.",
            ),
            ("effectiveFrom", json!(" "), "Effective from is required."),
            ("maxLetterWeightOunces", json!({ "toString": 1 }), NO_TEXT),
        ] {
            asked[field] = wrong;
            assert_eq!(refused(made(&asked)), told);
        }
    }

    #[test]
    fn a_change_depends_on_what_the_policy_is() {
        let stored = |kind: &str| Stored {
            id: "evt_1".into(),
            version: 1,
            position: 1,
            kind: kind.into(),
            payload: json!({ "policyId": "opp_1", "status": "draft" }),
            metadata: json!({}),
            performed_by_user_id: "usr_1".into(),
            for_account_id: "acc_1".into(),
        };
        let held =
            |kinds: &[&str]| held(&kinds.iter().map(|kind| stored(kind)).collect::<Vec<_>>());
        assert_eq!(held(&[]), Ok(None));
        assert!(held(&[ACTIVATED]).is_err() && held(&[CREATED, "other"]).is_err());
        let terms = Terms::read(&body()).unwrap();
        for (change, done, retired) in [
            (
                Change::Revise(&terms),
                "revised",
                "Retired postage policies cannot be revised.",
            ),
            (
                Change::Activate(" now "),
                "activated",
                "Retired postage policies cannot be activated.",
            ),
            (
                Change::Retire(" now "),
                "retired",
                "Postage policy is already retired.",
            ),
        ] {
            let missing = format!("Postage policy must be created before it can be {done}.");
            assert_eq!(refused(change.decide(None, "usr_1")), missing);
            let over = held(&[CREATED, REVISED, ACTIVATED, RETIRED]).unwrap();
            assert_eq!(refused(change.decide(over, "usr_1")), retired);
            let open = held(&[CREATED, ACTIVATED]).unwrap();
            let event = change.decide(open, "usr_1").unwrap();
            assert_eq!(event.kind, format!("ordering.postage-policy.{done}"));
        }
        let open = || held(&[CREATED]).unwrap();
        let told =
            |change: Change<'_>| js::stringify(&change.decide(open(), "usr_1").unwrap().payload);
        assert_eq!(
            told(Change::Activate(" now ")),
            r#"{"policyId":"opp_1","activatedByUserId":"usr_1","activationReason":"now"}"#
        );
        assert_eq!(
            told(Change::Retire("now")),
            r#"{"policyId":"opp_1","retiredByUserId":"usr_1","retirementReason":"now"}"#
        );
        let blank = refused(Change::Activate(" ").decide(open(), "usr_1"));
        assert_eq!(blank, "Activation reason is required.");
    }

    #[test]
    fn a_policy_is_in_force_while_it_is_active_and_its_time_is_now() {
        let time = |text: &str| instant(text).unwrap();
        let held = |status: &str, from: &str, until: Value| Held {
            id: "opp_1".into(),
            status: status.into(),
            from: from.into(),
            until,
        };
        let (from, until) = ("2026-01-01T00:00:00Z", "2026-02-01T00:00:00Z");
        let open = held("active", from, Value::Null);
        assert!(open.is_in_force(time(from)) && !open.is_in_force(time(from) - 1));
        let ends = held("active", from, until.into());
        assert!(ends.is_in_force(time(until) - 1) && !ends.is_in_force(time(until)));
        for status in ["draft", "retired"] {
            assert!(!held(status, from, Value::Null).is_in_force(time(until)));
        }
        assert!(!held("active", "soon", Value::Null).is_in_force(time(until)));
        assert!(!held("active", from, "later".into()).is_in_force(time(from)));
    }

    #[test]
    fn a_copy_says_what_the_policy_says() {
        let copy = |payload: &Value| Asked::stored(payload).unwrap().payload().unwrap();
        assert_eq!(js::stringify(&copy(&usual())), js::stringify(&usual()));
        let mut bare = usual();
        for (field, ..) in LISTS {
            bare[field] = json!([]);
        }
        assert_eq!(js::stringify(&copy(&json!({}))), js::stringify(&bare));
    }

    /// The answers are the TypeScript's.
    #[test]
    fn a_preview_takes_any_number() {
        let plan = |body: Value| preview(&body).unwrap().body["packagePlan"].take();
        let letter = plan(json!({ "policy": usual() }));
        assert_eq!(letter["packages"][0]["mailpieceClass"], "letter");
        let odd = plan(json!({ "policy": usual(), "quantity": "many", "unitLengthInches": "x" }));
        assert_eq!(odd["letterEligibility"]["eligible"], true);
        assert!(odd["packages"][0]["weightOunces"].is_null());
        let bare = plan(json!({ "unitLengthInches": "x", "quantity": 2 }));
        assert_eq!(bare["packages"][0]["mailpieceClass"], "parcel");
        assert!(bare["packages"][0]["lengthInches"].is_null());
        assert_eq!(bare["postagePolicySnapshot"]["policyVersion"], "");
        assert_eq!(bare["postagePolicySnapshot"]["signatureRequired"], false);
        let nothing = "Cannot read properties of null (reading 'policy')";
        assert_eq!(refused(preview(&Value::Null)), nothing);
    }
}
