//! What `fulfillment.support-return-labels` decides for one support case: the return
//! it asks for, the label that return is to have, and what is recorded of both.
use crate::{Event, LABEL_FAILED, Marks, PROVIDER, REQUESTED, Refused, Return, required, text};
use chase_sets_fulfillment_order_source_runner::creation::address;
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

/// Why a label could not be asked for yet. The work is tried again.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Unready(pub &'static str);

/// Why a return gets no label, in `ReturnShipmentLabelFailureReason`'s words.
pub(crate) const UNLINKED: &str = "invalid-return-linkage";
pub(crate) const CONFLICT: &str = "duplicate-authorization";
pub(crate) const ENDED: &str = "policy-cancelled";
/// A label was bought, and its return had ended by then. Nobody asks for the money back.
pub(crate) const LEFT_OVER: &str = "label-left-over";
/// Why a purchase failed, in the same words.
pub(crate) const UNSUPPORTED: &str = "unsupported-parcel";
pub(crate) const REJECTED: &str = "label-purchase-rejected";
pub(crate) const PROVIDER_ERROR: &str = "provider-error";
/// Why a cancelled case's label is voided.
pub(crate) const CANCELLED: &str = "support-request-cancelled";

const POLICY: &str = "support-return-label-v1";
const TO_SELLER: &str = "return-to-seller";
const INSTRUCTIONS: &str =
    "Use the provided label and keep the carrier receipt until the return is complete.";

/// The support case a label is asked for, as the work row keeps it.
pub struct Case<'a> {
    pub support: &'a str,
    pub flow: Option<&'a str>,
    /// 14 and 30 days after it was resolved.
    pub ship_by: Option<&'a str>,
    pub return_by: Option<&'a str>,
}

/// The case's order and the shipment its lines left in
/// (`loadSupportReturnLabelSource`), with what authorizes the return.
pub struct Source {
    pub order: String,
    pub shipment: String,
    pub seller: String,
    pub lines: Value,
    pub destination: Value,
    pub origin: Value,
    pub plan: Option<Value>,
    /// The remedy's own support case and directive.
    pub remedy: Option<(String, String)>,
}

/// The return a case asks for (`ReturnLabelDirective`).
pub struct Directive<'a> {
    case: &'a Case<'a>,
    source: Source,
    pub return_id: String,
    pub remedy: String,
    lines: Vec<String>,
    from: Value,
    to: Value,
    package: Value,
    service: &'static str,
    payer: &'static str,
    ship_by: &'a str,
    return_by: &'a str,
}

/// `typedSuffix`
fn suffix(support: &str) -> Result<&str, Unready> {
    let id = js::trim(support);
    Some(id.strip_prefix("sup_").unwrap_or(id))
        .filter(|suffix| !suffix.is_empty())
        .ok_or(Unready("case-unreadable"))
}

/// `returnShipmentIdForSupportRequest`
pub fn return_id(support: &str) -> Result<String, Unready> {
    suffix(support).map(|suffix| format!("rsh_{suffix}"))
}

/// `returnLabelRemedyIdForSupportRequest`
pub fn remedy_id(support: &str) -> Result<String, Unready> {
    suffix(support).map(|suffix| format!("rmd_{suffix}"))
}

/// `returnLabelCostPayerForFlow`
fn payer(flow: Option<&str>) -> Result<&'static str, Unready> {
    match flow {
        Some(
            "product-not-as-described"
            | "product-damaged"
            | "wrong-product-received"
            | "authenticity-concern",
        ) => Ok("seller"),
        Some("return-request") => Ok("buyer"),
        _ => Err(Unready("flow-unsupported")),
    }
}

/// The package the return goes in: the parcel the order left in, else its first, and
/// for a letter the size of its envelope.
fn package(plan: Option<&Value>) -> Result<(Value, &'static str), Unready> {
    let packages = plan.and_then(|plan| plan.get("packages")?.as_array());
    let class = |package: &Value| {
        package
            .get("mailpieceClass")
            .and_then(Value::as_str)
            .map(str::to_owned)
    };
    let selected = packages.and_then(|all| {
        all.iter()
            .find(|package| class(package).as_deref() == Some("parcel"))
            .or(all.first())
    });
    let selected = selected.ok_or(Unready("package-missing"))?;
    let letter = class(selected).as_deref() == Some("letter");
    let size = |name: &str, envelope: f64| {
        if letter {
            envelope.into()
        } else {
            selected.get(name).cloned().unwrap_or(Value::Null)
        }
    };
    let service = match selected.get("serviceLevel").and_then(Value::as_str) {
        Some("priority-parcel" | "expedited-parcel") => "usps_priority",
        _ => "usps_ground_advantage",
    };
    let package = json!({
        "lengthInches": size("lengthInches", 9.5),
        "widthInches": size("widthInches", 4.125),
        "heightInches": size("heightInches", 0.25),
        "weightOunces": selected.get("weightOunces"),
    });
    Ok((package, service))
}

impl<'a> Directive<'a> {
    pub fn of(case: &'a Case<'a>, source: Source) -> Result<Self, Unready> {
        let payer = payer(case.flow)?;
        let (package, service) = package(source.plan.as_ref())?;
        let resolved = Unready("case-unreadable");
        let unaddressed = |_| Unready("address-unreadable");
        Ok(Self {
            return_id: return_id(case.support)?,
            remedy: remedy_id(case.support)?,
            lines: source
                .lines
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect(),
            from: address(Some(&source.destination)).map_err(unaddressed)?,
            to: address(Some(&source.origin)).map_err(unaddressed)?,
            package,
            service,
            payer,
            ship_by: case.ship_by.ok_or(resolved)?,
            return_by: case.return_by.ok_or(resolved)?,
            case,
            source,
        })
    }

    /// Whether the case may have this return (`validateReturnShipmentLinkage`). The
    /// source's own query has matched the order, its shipment and the lines.
    pub fn authorized(&self) -> bool {
        let unique = |(at, line): (usize, &String)| {
            !js::trim(line).is_empty() && !self.lines[..at].contains(line)
        };
        let (case, directive) = match &self.source.remedy {
            Some((case, directive)) => (case.as_str(), directive.as_str()),
            None => return false,
        };
        !self.lines.is_empty()
            && self.lines.iter().enumerate().all(unique)
            && case == self.case.support
            && directive == TO_SELLER
    }

    /// Whether a return that exists is the one this case asks for. A return from before
    /// its lines were recorded must be authorized again.
    pub fn is_of(&self, state: &Return) -> Result<bool, Refused> {
        let same =
            |field: &str, own: &str| Ok(text(&state.request, field)?.as_deref() == Some(own));
        if !(same("remedyId", &self.remedy)?
            && same("supportRequestId", self.case.support)?
            && same("orderId", &self.source.order)?
            && same("outboundShipmentId", &self.source.shipment)?)
        {
            return Ok(false);
        }
        let lines: Vec<&str> = match state.request.get("affectedOrderLineIds") {
            None => Vec::new(),
            Some(lines) => {
                let lines = lines.as_array().ok_or(Refused)?;
                lines
                    .iter()
                    .map(|line| line.as_str().ok_or(Refused))
                    .collect::<Result<_, _>>()?
            }
        };
        if lines.is_empty() {
            return Ok(self.authorized());
        }
        Ok(lines.len() == self.lines.len()
            && lines
                .iter()
                .all(|line| self.lines.iter().any(|own| own == line)))
    }

    /// `RequestReturnShipment`
    pub fn request(&self, at: &str) -> Result<Event, Refused> {
        let mut lines = self
            .lines
            .iter()
            .map(|line| required(line))
            .collect::<Result<Vec<_>, _>>()?;
        // The ids are ASCII of one shape, for which `localeCompare` is byte order.
        lines.sort_unstable();
        if lines.is_empty() || lines.windows(2).any(|pair| pair[0] == pair[1]) {
            return Err(Refused);
        }
        let sizes = [
            "weightOunces",
            "lengthInches",
            "widthInches",
            "heightInches",
        ];
        let sized = |name| self.package[name].as_f64().is_some_and(|size| size > 0.0);
        if !sizes.into_iter().all(sized) {
            return Err(Refused);
        }
        let region = self.to["country"].as_str().ok_or(Refused)?.to_lowercase();
        let payload = json!({
            "returnShipmentId": self.return_id,
            "remedyId": self.remedy,
            "supportRequestId": self.case.support,
            "orderId": self.source.order,
            "outboundShipmentId": self.source.shipment,
            "affectedOrderLineIds": lines,
            "returnDirective": TO_SELLER,
            "shipFromSnapshot": self.from,
            "destinationSnapshot": {
                "destinationType": "seller",
                "sellerAccountId": required(&self.source.seller)?,
                "snapshotVersion": "outbound-shipment-origin-v1",
                "displayName": "Seller return",
                "displayInstructions": INSTRUCTIONS,
                "postalAddress": self.to,
                "region": region,
                "selectedAt": at,
            },
            "packageRequirements": self.package,
            "costPayer": self.payer,
            "costAllocationReference": self.reference(),
            "shipByDeadlineAt": self.ship_by,
            "returnByDeadlineAt": self.return_by,
            "metadata": self.metadata("request"),
            "requestedAt": at,
        });
        Ok((REQUESTED, payload))
    }

    /// What the purchase's operation keeps of its request.
    pub fn reservation(&self) -> Value {
        json!({
            "serviceLevel": self.service,
            "costPayer": self.payer,
            "costAllocationReference": self.reference(),
            "package": self.package,
        })
    }

    /// What the carrier is asked for: the return's own addresses and package, with the
    /// service this case asks for.
    pub fn order(&self, state: &Return) -> Value {
        let of = |name: &str| state.request.get(name).unwrap_or(&Value::Null);
        let mut package = of("packageRequirements").clone();
        if let Some(package) = package.as_object_mut() {
            package.insert("mailpieceClass".into(), "parcel".into());
        }
        let recipient = of("destinationSnapshot").get("postalAddress");
        json!({
            "sender": party(of("shipFromSnapshot")),
            "recipient": party(recipient.unwrap_or(&Value::Null)),
            "package": package,
            "serviceLevel": self.service,
        })
    }

    /// The names under which the label is attached.
    pub fn marks(&self) -> (String, String) {
        (self.causation("label-ready"), self.key())
    }

    /// `RecordReturnShipmentLabelPurchaseFailed`
    pub fn failed(&self, reason: &str, detail: &str, mode: &str, at: &str) -> Event {
        let detail = Some(js::trim(detail)).filter(|detail| !detail.is_empty());
        let payload = json!({
            "returnShipmentId": self.return_id,
            "failureReason": reason,
            "failureDetail": detail,
            "postageProviderName": PROVIDER,
            "postageProviderMode": mode,
            "metadata": self.metadata(&format!("label-failure:{reason}")),
            "failedAt": at,
        });
        (LABEL_FAILED, payload)
    }

    fn key(&self) -> String {
        format!("support-return-label:{}", self.case.support)
    }

    fn reference(&self) -> String {
        format!("support-return-postage:{}", self.case.support)
    }

    fn causation(&self, what: &str) -> String {
        format!("{}:{what}", self.key())
    }

    fn metadata(&self, what: &str) -> Value {
        json!({
            "correlationRemedyId": self.remedy,
            "causationId": self.causation(what),
            "idempotencyKey": self.key(),
            "policyVersion": POLICY,
        })
    }
}

/// The policy a label is attached under.
pub fn marks((causation, key): &(String, String)) -> Marks<'_> {
    Marks {
        causation,
        key,
        policy: Some(POLICY),
    }
}

/// `postageAddressFromSnapshot`
fn party(address: &Value) -> Value {
    let of = |name: &str| address.get(name);
    json!({
        "name": of("name"),
        "company": of("company"),
        "street1": of("line1"),
        "street2": of("line2"),
        "city": of("city"),
        "state": of("state"),
        "postalCode": of("postalCode"),
        "country": of("country"),
        "phone": of("phone"),
        "email": of("email"),
    })
}
