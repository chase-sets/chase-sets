//! What a seller asks a label for: the addresses, the package and the service of a request, or what the
//! shipment's plan says where it names none. `route.ts`, and the same names in `runtime.ts`.

use crate::{changes::Stop, packing::number, recovery::hex};
use chase_sets_api_mounts::{Failed, coerce};
use chase_sets_fulfillment_order_source_runner::creation;
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};

const FIELDS: [&str; 10] = [
    "Name",
    "Company",
    "Street1",
    "Street2",
    "City",
    "State",
    "PostalCode",
    "Country",
    "Phone",
    "Email",
];
/// What an address needs, and how a refusal names it.
const NEEDED: [(&str, &str); 6] = [
    ("name", "name"),
    ("line1", "line 1"),
    ("city", "city"),
    ("state", "state"),
    ("postalCode", "postal code"),
    ("country", "country"),
];
/// What makes two addresses the same.
const COMPARED: [&str; 10] = [
    "name",
    "company",
    "line1",
    "line2",
    "city",
    "state",
    "postalCode",
    "country",
    "phone",
    "email",
];
/// What a request keeps of the plan's postage policy.
const POLICY: [&str; 9] = [
    "policyVersion",
    "parcelRequired",
    "parcelReasons",
    "signatureRequired",
    "signatureReasons",
    "insuranceRequired",
    "insuranceReasons",
    "insuredValueAmount",
    "shippingEvidenceTier",
];

pub const NEEDS_REASON: &str =
    "Address override reason is required when label addresses differ from shipment snapshots.";
pub const NO_PACKAGE: &str = "This shipment has no saved package size. Open it, enter the size and weight, and buy the label there.";
pub const NEEDS_PARCEL: &str =
    "Parcel postage is required by the committed postage policy snapshot for this shipment.";
pub const NEEDS_INSURANCE: &str =
    "Carrier insurance is required by the committed postage policy snapshot for this shipment.";

/// What a request's body says.
#[derive(Debug, Default, PartialEq)]
pub struct Asked {
    pub service: Option<String>,
    /// Addresses as a shipment keeps them, not looked at yet.
    pub sender: Option<Value>,
    pub recipient: Option<Value>,
    pub reason: String,
    pub package: Option<Value>,
}

impl Asked {
    /// None where reading the body throws.
    pub fn read(body: &Value) -> Option<Self> {
        if body.is_null() {
            return None;
        }
        let service = body
            .get("serviceLevel")
            .filter(|service| is_truthy(service));
        Some(Self {
            service: match service {
                Some(service) => Some(coerce::string(service)?),
                None => None,
            },
            sender: address(body, "sender")?,
            recipient: address(body, "recipient")?,
            reason: js::trim(body["overrideReason"].as_str().unwrap_or_default()).to_owned(),
            package: package(body)?,
        })
    }
}

/// `readAddress`, under the names a shipment keeps. The outer None is what throws.
fn address(body: &Value, side: &str) -> Option<Option<Value>> {
    let of = |field: &str| body.get(format!("{side}{field}"));
    if !FIELDS
        .iter()
        .any(|field| of(field).is_some_and(Value::is_string))
    {
        return Some(None);
    }
    let text = |field: &str| coerce::text(of(field));
    let maybe = |field: &str| of(field).filter(|value| value.is_string());
    let country = match of("Country") {
        None | Some(Value::Null) => "US".to_owned(),
        Some(country) => coerce::string(country)?,
    };
    Some(Some(json!({
        "name": text("Name")?,
        "company": maybe("Company"),
        "line1": text("Street1")?,
        "line2": maybe("Street2"),
        "city": text("City")?,
        "state": text("State")?,
        "postalCode": text("PostalCode")?,
        "country": country,
        "phone": maybe("Phone"),
        "email": maybe("Email"),
    })))
}

/// `readPackageInput`. A size that is no number is null, as it is stored. The outer None is what throws.
fn package(body: &Value) -> Option<Option<Value>> {
    let sizes = [
        ("lengthInches", "packageLengthInches"),
        ("widthInches", "packageWidthInches"),
        ("heightInches", "packageHeightInches"),
        ("weightOunces", "packageWeightOunces"),
    ];
    if sizes.iter().all(|(_, given)| body.get(given).is_none()) {
        return Some(None);
    }
    let mut package = Map::new();
    for (name, given) in sizes {
        let size = match body.get(given) {
            Some(size) => coerce::number(size)?,
            None => f64::NAN,
        };
        package.insert(name.to_owned(), number(size));
    }
    Some(Some(package.into()))
}

/// JavaScript's `Boolean(value)`.
fn is_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(number) => number.as_f64() != Some(0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// `normalizeAddressSnapshot`, whose first missing field is told by the name of the address.
fn snapshot(of: &Value, called: &str) -> Result<Value, Stop> {
    let lacks = |field: &str| {
        let text = of.get(field).and_then(Value::as_str).unwrap_or_default();
        js::trim(text).is_empty()
    };
    if let Some((_, name)) = NEEDED.iter().find(|(field, _)| lacks(field)) {
        return Err(Stop::Told(format!("{called} {name} is required.").into()));
    }
    creation::address(Some(of)).map_err(|_| {
        // Only the address a carrier suggested can lack something now.
        let suggested = &of["verification"]["suggestedAddress"];
        let Err(why) = snapshot(suggested, "Suggested address") else {
            return Failed("an address that could not be read".into()).into();
        };
        why
    })
}

/// `postageAddressFromSnapshot`
fn postal(address: &Value) -> Value {
    json!({
        "name": address["name"],
        "company": address["company"],
        "street1": address["line1"],
        "street2": address["line2"],
        "city": address["city"],
        "state": address["state"],
        "postalCode": address["postalCode"],
        "country": address["country"],
        "phone": address["phone"],
        "email": address["email"],
    })
}

/// What a shipment's page has for its label.
#[derive(Debug)]
pub struct Planned<'a> {
    pub origin: &'a Value,
    pub destination: &'a Value,
    pub plan: &'a Value,
}

/// A label to buy.
#[derive(Debug)]
pub struct Wanted {
    /// What the operation keeps, and what the carrier is asked for.
    pub request: Value,
    /// The addresses it is bought with in place of the shipment's own, as the shipment records them.
    pub override_audit: Value,
    /// Why the plan's postage policy does not allow it.
    pub refusal: Option<&'static str>,
}

impl Wanted {
    /// The label that is asked for at a time, by a user.
    pub fn new(
        shipment: &str,
        asked: &Asked,
        planned: &Planned<'_>,
        user: &str,
        at: &str,
    ) -> Result<Self, Stop> {
        let origin = snapshot(planned.origin, "Shipping origin")?;
        let destination = snapshot(planned.destination, "Shipping destination")?;
        let sent = |given: &Option<Value>, own: &Value| match given {
            Some(given) => snapshot(given, "Address"),
            None => Ok(own.clone()),
        };
        let sender = sent(&asked.sender, &origin)?;
        let recipient = sent(&asked.recipient, &destination)?;
        let differs =
            |one: &Value, other: &Value| COMPARED.iter().any(|field| one[field] != other[field]);
        let side = match (differs(&origin, &sender), differs(&destination, &recipient)) {
            (true, true) => Some("both"),
            (true, false) => Some("sender"),
            (false, true) => Some("recipient"),
            (false, false) => None,
        };
        if side.is_some() && asked.reason.is_empty() {
            return Err(Stop::told(NEEDS_REASON));
        }
        let package = match &asked.package {
            Some(package) => package.clone(),
            None => planned_package(planned.plan)?,
        };
        let class = package.get("mailpieceClass").and_then(Value::as_str);
        let is_flat = matches!(class, Some("letter" | "flat"));
        let service = asked.service.as_deref().unwrap_or(if is_flat {
            "First"
        } else {
            "USPS_GROUND_ADVANTAGE"
        });
        let policy = &planned.plan["postagePolicySnapshot"];
        let says = |field: &str| is_truthy(&policy[field]);
        let amount = &policy["insuredValueAmount"];
        let is_letter_mail = matches!(
            js::trim(service).to_lowercase().as_str(),
            "first" | "letter" | "usps_first" | "usps_first_class_mail"
        );
        let refusal = if says("parcelRequired") && (is_flat || is_letter_mail) {
            Some(NEEDS_PARCEL)
        } else if says("insuranceRequired") && !is_truthy(amount) {
            Some(NEEDS_INSURANCE)
        } else {
            None
        };
        let kept = |field: &&str| Some(((*field).to_owned(), policy.get(field)?.clone()));
        let request = json!({
            "subjectKind": "shipment",
            "subjectId": shipment,
            "serviceLevel": service,
            "deliveryConfirmation": says("signatureRequired").then_some("signature"),
            "insuranceAmount": if says("insuranceRequired") { amount } else { &Value::Null },
            "labelSize": (class == Some("letter")).then_some("7x3"),
            "sender": postal(&sender),
            "recipient": postal(&recipient),
            "package": package,
            "addressOverride": side.map(|side| json!({
                "changedSide": side, "reason": asked.reason, "actor": user, "timestamp": at,
            })),
            "postagePolicySnapshot":
                is_truthy(policy).then(|| POLICY.iter().filter_map(kept).collect::<Map<_, _>>()),
        });
        let override_audit = side.map(|side| {
            json!({
                "originalSenderSnapshot": origin,
                "submittedSenderAddress": sender,
                "originalRecipientSnapshot": destination,
                "submittedRecipientAddress": recipient,
                "changedSide": side,
                "reason": asked.reason,
                "actor": user,
                "timestamp": at,
            })
        });
        Ok(Self {
            request,
            override_audit: override_audit.into(),
            refusal,
        })
    }

    /// What an attempt with the same key must ask for again. The time of an address of its own is this
    /// attempt's: the same purchase asked again is not another one.
    pub fn asks(&self) -> Value {
        let mut request = self.request.clone();
        if let Some(own) = request["addressOverride"].as_object_mut() {
            own.remove("timestamp");
        }
        request
    }
}

/// `postagePackageFromShippingPlan`
fn planned_package(plan: &Value) -> Result<Value, Stop> {
    let packages = match &plan["packages"] {
        Value::Null => &[],
        Value::Array(packages) if !packages.contains(&Value::Null) => &**packages,
        _ => return Err(Failed("a plan whose packages could not be read".into()).into()),
    };
    let is_parcel = |package: &&Value| package["mailpieceClass"] == "parcel";
    let package = packages.iter().find(is_parcel).or(packages.first());
    let package = package.ok_or(Stop::told(NO_PACKAGE))?;
    let mut sizes = Map::new();
    let mut keep = |field: &str| {
        if let Some(value) = package.get(field) {
            sizes.insert(field.to_owned(), value.clone());
        }
    };
    keep("mailpieceClass");
    keep("weightOunces");
    if package["mailpieceClass"] == "letter" {
        sizes.insert("lengthInches".into(), json!(9.5));
        sizes.insert("widthInches".into(), json!(4.125));
        sizes.insert("heightInches".into(), json!(0.25));
    } else {
        ["lengthInches", "widthInches", "heightInches"]
            .into_iter()
            .for_each(keep);
    }
    Ok(sizes.into())
}

/// `fulfillmentMutationRequestHash`
pub fn hash(
    [tenant, seller, shipment]: [&str; 3],
    kind: &str,
    target: &str,
    request: &Value,
) -> String {
    hex(js::identity(&json!({
        "schemaVersion": 1,
        "commandKind": kind,
        "tenantId": tenant,
        "sellerAccountId": seller,
        "shipmentId": shipment,
        "target": target,
        "request": request,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn place(name: &str) -> Value {
        json!({
            "name": name, "company": null, "line1": "1 Main St", "line2": null, "city": "Austin",
            "state": "TX", "postalCode": "78701", "country": "US", "phone": null, "email": null,
        })
    }

    fn plan(class: &str) -> Value {
        json!({ "packages": [{
            "mailpieceClass": class, "weightOunces": 1, "lengthInches": 9, "widthInches": 6,
            "heightInches": 1, "note": "kept elsewhere",
        }] })
    }

    fn wanted(body: Value, plan: &Value) -> Result<Wanted, String> {
        let (origin, destination) = (place("Seller"), place("Buyer"));
        let planned = Planned {
            origin: &origin,
            destination: &destination,
            plan,
        };
        let asked = Asked::read(&body).expect("a body");
        let at = "2026-01-02T03:04:05.678Z";
        Wanted::new("shp_1", &asked, &planned, "usr_1", at).map_err(|stop| stop.words().into())
    }

    #[test]
    fn a_request_that_names_nothing_takes_the_plan() {
        let letter = wanted(json!({}), &plan("letter")).unwrap();
        assert_eq!(letter.refusal, None);
        assert_eq!(letter.override_audit, Value::Null);
        assert_eq!(letter.request["serviceLevel"], "First");
        assert_eq!(letter.request["labelSize"], "7x3");
        assert_eq!(
            letter.request["package"],
            json!({
                "mailpieceClass": "letter", "weightOunces": 1, "lengthInches": 9.5,
                "widthInches": 4.125, "heightInches": 0.25,
            })
        );
        assert_eq!(letter.request["postagePolicySnapshot"], Value::Null);
        let parcel = wanted(json!({}), &plan("parcel")).unwrap();
        assert_eq!(parcel.request["serviceLevel"], "USPS_GROUND_ADVANTAGE");
        assert_eq!(parcel.request["labelSize"], Value::Null);
        assert_eq!(parcel.request["package"]["lengthInches"], 9);
        assert_eq!(parcel.request["package"].get("note"), None);
        assert_eq!(wanted(json!({}), &json!({})).unwrap_err(), NO_PACKAGE);
    }

    #[test]
    fn a_parcel_is_taken_before_any_other_package() {
        let mut two = plan("flat");
        let parcel = plan("parcel")["packages"][0].clone();
        two["packages"].as_array_mut().unwrap().push(parcel);
        let wanted = wanted(json!({}), &two).unwrap();
        assert_eq!(wanted.request["package"]["mailpieceClass"], "parcel");
    }

    #[test]
    fn another_address_needs_a_reason_and_is_recorded() {
        let mut body = json!({
            "recipientName": "Somebody", "recipientStreet1": "2 Side St", "recipientCity": "Austin",
            "recipientState": "TX", "recipientPostalCode": "78702",
        });
        let plan = plan("parcel");
        assert_eq!(wanted(body.clone(), &plan).unwrap_err(), NEEDS_REASON);
        body["overrideReason"] = "  moved  ".into();
        let wanted = wanted(body.clone(), &plan).unwrap();
        assert_eq!(
            wanted.request["addressOverride"],
            json!({
                "changedSide": "recipient", "reason": "moved", "actor": "usr_1",
                "timestamp": "2026-01-02T03:04:05.678Z",
            })
        );
        assert_eq!(wanted.request["recipient"]["street1"], "2 Side St");
        assert_eq!(wanted.request["recipient"]["country"], "US");
        assert_eq!(
            wanted.override_audit["originalRecipientSnapshot"]["line1"],
            "1 Main St"
        );
        // The same purchase asked again is not another one because time has passed.
        assert_eq!(wanted.asks()["addressOverride"].get("timestamp"), None);
        body["recipientCity"] = " ".into();
        let refused = super::tests::wanted(body, &plan).unwrap_err();
        assert_eq!(refused, "Address city is required.");
    }

    #[test]
    fn the_plans_policy_is_kept() {
        let mut plan = plan("parcel");
        plan["postagePolicySnapshot"] =
            json!({ "parcelRequired": true, "insuranceRequired": true });
        let refusal = |body: Value, plan: &Value| wanted(body, plan).unwrap().refusal;
        assert_eq!(refusal(json!({}), &plan), Some(NEEDS_INSURANCE));
        plan["postagePolicySnapshot"]["insuredValueAmount"] = "250.00".into();
        plan["postagePolicySnapshot"]["signatureRequired"] = true.into();
        assert_eq!(refusal(json!({}), &plan), None);
        let letter = json!({ "serviceLevel": " First " });
        assert_eq!(refusal(letter, &plan), Some(NEEDS_PARCEL));
        let request = wanted(json!({}), &plan).unwrap().request;
        assert_eq!(request["insuranceAmount"], "250.00");
        assert_eq!(request["deliveryConfirmation"], "signature");
    }

    #[test]
    fn a_body_is_read_as_javascript_reads_it() {
        assert_eq!(Asked::read(&Value::Null), None);
        assert_eq!(Asked::read(&json!([])), Some(Asked::default()));
        let asked =
            Asked::read(&json!({ "packageWeightOunces": "3", "serviceLevel": "" })).unwrap();
        assert_eq!(asked.service, None);
        assert_eq!(
            asked.package,
            Some(json!({
                "lengthInches": null, "widthInches": null, "heightInches": null, "weightOunces": 3,
            }))
        );
    }
}
