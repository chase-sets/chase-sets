//! The Listing Evidence Policy: a stored value as the incumbent decodes it, the
//! hashes it takes of it, and the evidence it asks of one listing.
use crate::Stop;
use chase_sets_projection_runner::js;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::cmp::Reverse;

pub const KEY: &str = "marketplace.listing-evidence";

/// What Marketplace knows of the Catalog Item `$1` that a policy selects on, and whether some of it may still be
/// missing: the copy is replayed or lost its rows, the item's own stream stopped, or no publication of it arrived.
/// One statement, because a reset commits its mark together with the emptied tables.
pub const CATALOG_ARRIVED: &str = "SELECT item.blueprint_id, item.category_ids,
       COALESCE(item.status, 'draft') = 'draft'
         OR NOT EXISTS (
           SELECT 1
           FROM event_projection_group_generations AS generation
           WHERE generation.target_context_name = 'marketplace'
             AND generation.projection_name = 'marketplace-catalog-item-projection'
             AND generation.state = 'active'
         )
         OR EXISTS (
           SELECT 1
           FROM unnest(ARRAY['marketplace-catalog-item-projection:catalog:v4']) AS requested(checkpoint_key)
           LEFT JOIN event_subscription_checkpoints AS checkpoint
             ON checkpoint.checkpoint_key = requested.checkpoint_key
           LEFT JOIN event_projection_recovery_markers AS recovery
             ON recovery.projection_kind = 'subscription'
            AND recovery.projection_key = requested.checkpoint_key
           WHERE CASE
             WHEN checkpoint.last_global_position > 0
               THEN recovery.last_global_position IS NULL
                 OR recovery.last_global_position < checkpoint.last_global_position
             ELSE recovery.last_global_position IS NULL AND (
               SELECT application.updated_at
               FROM event_subscription_applications AS application
               WHERE application.projection_key = requested.checkpoint_key AND application.status = 'applied'
               ORDER BY application.updated_at
               LIMIT 1
             ) IS NOT NULL
           END
         )
         OR EXISTS (
           SELECT 1
           FROM event_projection_blocked_streams AS stopped
           WHERE stopped.projection_key = 'marketplace-catalog-item-projection:catalog:v4'
             AND stopped.stream_id = 'catalog.item-' || $1::text
             AND stopped.state IN ('blocked', 'retrying')
         ) AS is_pending
     FROM (SELECT) AS one
     LEFT JOIN (
       SELECT blueprint_id, category_ids, status
       FROM marketplace_catalog_items
       WHERE catalog_item_id = $1
     ) AS item ON true";

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Policy {
    schema_version: u32,
    rules: Vec<Rule>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Rule {
    rule_id: String,
    explanation_code: String,
    priority: u32,
    selector: Selector,
    outcome: Outcome,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Selector {
    catalog_item_ids: Vec<String>,
    product_ids: Vec<String>,
    blueprint_ids: Vec<String>,
    category_ids: Vec<String>,
    options: Vec<Selected>,
    graded_item: Option<bool>,
    price_band: Option<Band>,
    seller: Seller,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Selected {
    dimension_id: String,
    option_id: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Band {
    minimum_amount: Option<String>,
    maximum_amount: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Seller {
    minimum_review_count: Option<u32>,
    badge_keys: Vec<String>,
    risk_levels: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Outcome {
    minimum_photo_count: u32,
    required_slots: Vec<Slot>,
    seller_trust: Option<Trust>,
    buyer_acknowledgment: Acknowledgment,
    /// Absent, never null: a rule without a format has no member to hash.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    certificate_number: Option<Digits>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Slot {
    pub slot_id: String,
    pub view_kind: String,
    pub minimum_width_pixels: Option<u32>,
    pub minimum_height_pixels: Option<u32>,
    pub maximum_age_hours: Option<u32>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Trust {
    satisfaction: Any,
    minimum_review_count: u32,
    accepted_badge_keys: Vec<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Any {
    Any,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Acknowledgment {
    None,
    Required,
}

/// `CertificateNumberFormat`.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Digits {
    pub minimum_digits: u32,
    pub maximum_digits: u32,
}

/// `ResolvedListingEvidenceRequirements`.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Requirements {
    pub minimum_photo_count: u32,
    pub required_slots: Vec<Slot>,
    pub seller_trust_requirements: Vec<SellerTrust>,
    buyer_acknowledgment: Acknowledgment,
}

impl Requirements {
    /// What a stored snapshot asks of a listing's photos, and nothing of its seller. An older one may say
    /// less of the rest.
    pub fn of_photos(stored: &Value) -> Option<Self> {
        let mut slots: Vec<Slot> = Vec::deserialize(&stored["requiredSlots"]).ok()?;
        slots.sort_by_cached_key(|slot| collation(&slot.slot_id));
        Some(Self {
            minimum_photo_count: u32::try_from(stored["minimumPhotoCount"].as_u64()?).ok()?,
            required_slots: slots,
            seller_trust_requirements: Vec::new(),
            buyer_acknowledgment: Acknowledgment::None,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SellerTrust {
    rule_id: String,
    satisfaction: Any,
    pub minimum_review_count: u32,
    pub accepted_badge_keys: Vec<String>,
}

/// What a listing is and who sells it, as the policy selects on them. No
/// evaluation knows a seller's risk level.
#[derive(Clone, Debug)]
pub struct Facts<'a> {
    pub catalog_item: &'a str,
    pub product: &'a str,
    pub blueprint: Option<&'a str>,
    pub categories: &'a [String],
    /// `None` for a listing that never recorded them.
    pub options: Option<&'a [(&'a str, &'a str)]>,
    pub graded: bool,
    pub price: &'a str,
    pub reviews: i64,
    pub badges: &'a [String],
}

/// The document a policy was read from.
#[derive(Clone, Debug, Default)]
pub struct Document {
    pub id: Option<String>,
    pub version: Option<i64>,
}

/// What a policy asks of one listing.
#[derive(Clone, Debug)]
pub struct Asked<'a> {
    matched: Vec<&'a Rule>,
    pub requirements: Requirements,
}

impl<'a> Asked<'a> {
    /// The ids of the rules that matched, in the order of the policy.
    pub fn rules(&self) -> Vec<&'a str> {
        let rules = self.matched.iter();
        rules.map(|rule| rule.rule_id.as_str()).collect()
    }
}

/// `ListingEvidenceRequirementSnapshot`, with the requirements it carries.
#[derive(Clone, Debug)]
pub struct Snapshot {
    pub requirements: Requirements,
    /// What a graded card's certification number must be, by every rule that
    /// matched. No snapshot stores them.
    pub certificates: Vec<Digits>,
    pub stored: Value,
}

/// `localeCompare`'s order over the characters ids and member names are made
/// of: punctuation, digits, then letters, and lower case before upper only
/// where nothing else differs. `None` for any other character.
pub fn collation(text: &str) -> Option<(Vec<u8>, Vec<bool>)> {
    let primary = |byte: u8| match byte {
        b'_' => Some(0),
        b'-' => Some(1),
        b':' => Some(2),
        b'.' => Some(3),
        b'0'..=b'9' | b'a'..=b'z' => Some(byte),
        b'A'..=b'Z' => Some(byte.to_ascii_lowercase()),
        _ => None,
    };
    Some((
        text.bytes().map(primary).collect::<Option<_>>()?,
        text.bytes().map(|byte| byte.is_ascii_uppercase()).collect(),
    ))
}

/// Whether the keys are in `localeCompare`'s order. The incumbent sorts a
/// stored value again as it decodes it; one that would move is refused.
fn ordered<K: Ord>(mut keys: impl Iterator<Item = Option<K>>) -> bool {
    let mut last = None;
    keys.all(|key| {
        let next = key.is_some() && last <= key;
        last = key;
        next
    })
}

/// `stringList`: trimmed, sorted and without repeats already.
fn list(values: &[String]) -> bool {
    let mut sorted = values.to_vec();
    js::sort(&mut sorted);
    sorted.dedup();
    sorted == values && values.iter().all(|value| plain(value))
}

fn plain(text: &str) -> bool {
    !text.is_empty() && js::trim(text) == text
}

/// `tryMoneyToCents`.
pub fn cents(amount: &str) -> Option<u64> {
    let (whole, fraction) = match js::trim(amount).split_once('.') {
        Some((whole, fraction)) if (1..=2).contains(&fraction.len()) => (whole, fraction),
        Some(_) => return None,
        None => (js::trim(amount), ""),
    };
    let digits = |text: &str| text.bytes().all(|byte| byte.is_ascii_digit());
    if whole.is_empty() || !digits(whole) || !digits(fraction) {
        return None;
    }
    // Leading zeros aside, a whole part past ten digits is past the maximum.
    let whole = whole.trim_start_matches('0');
    let whole: u64 = match whole.len() {
        0 => 0,
        1..=10 => whole.parse().ok()?,
        _ => return None,
    };
    let fraction: u64 = format!("{fraction:0<2}").parse().ok()?;
    Some(whole * 100 + fraction)
}

/// `nullableMoney`: absent, or the amount as `centsToMoneyAmount` renders it.
fn money(amount: Option<&String>) -> bool {
    amount.is_none_or(|amount| {
        cents(amount).is_some_and(|cents| *amount == format!("{}.{:02}", cents / 100, cents % 100))
    })
}

impl Policy {
    /// `decodeListingEvidencePolicyValue`, for a value it would leave as it is.
    /// Every command that stores a policy decodes it first, so its limits are
    /// not repeated here; a value it would rewrite is refused.
    pub fn read(stored: &Value) -> Result<Self, Stop> {
        let policy = Self::deserialize(stored).map_err(|_| Stop::Stall)?;
        let rules = &policy.rules;
        let ranked = rules
            .iter()
            .map(|rule| Some((rule.priority, collation(&rule.rule_id)?)));
        if policy.schema_version == 1 && ordered(ranked) && rules.iter().all(Rule::normal) {
            Ok(policy)
        } else {
            Err(Stop::Stall)
        }
    }

    /// What `listingEvidencePolicyHash` is of: the part of a stored value that this reads.
    pub fn hashed(&self) -> Value {
        json!({ "schemaVersion": self.schema_version, "rules": self.rules })
    }

    /// `listingEvidencePolicyHash`.
    pub fn hash(&self) -> Result<String, Stop> {
        hash(&self.hashed())
    }

    /// `catalogFactsPending` of `evaluateListingEvidencePolicy`: whether a rule that does not match would under
    /// another Blueprint and other Categories, for an item whose Catalog facts have not all arrived. `None` where
    /// the incumbent throws: a rule reads options the listing never recorded.
    pub fn awaits(&self, facts: &Facts<'_>) -> Option<bool> {
        let price = cents(facts.price);
        for Rule { selector, .. } in &self.rules {
            if selector.names(facts) && facts.options.is_some() {
                // What else keeps it from matching would still.
                continue;
            }
            let open = Selector {
                blueprint_ids: Vec::new(),
                category_ids: Vec::new(),
                ..selector.clone()
            };
            if !open.names(facts) {
                continue;
            }
            if facts.options.is_none() && !open.options.is_empty() {
                return None;
            }
            if !selector.names(facts) && price.is_some_and(|price| open.matches(facts, price)) {
                return Some(true);
            }
        }
        Some(false)
    }

    /// `evaluateListingEvidencePolicy`: the rules that match, and what they ask for together. `None` where the
    /// incumbent throws: a rule reads options the listing never recorded.
    pub fn asks(&self, facts: &Facts<'_>) -> Result<Option<Asked<'_>>, Stop> {
        let reads = |rule: &Rule| !rule.selector.options.is_empty() && rule.selector.names(facts);
        if facts.options.is_none() && self.rules.iter().any(reads) {
            return Ok(None);
        }
        let price = cents(facts.price);
        let matched: Vec<&Rule> = self
            .rules
            .iter()
            .filter(|rule| price.is_some_and(|price| rule.selector.matches(facts, price)))
            .collect();
        let mut slots: Vec<Slot> = Vec::new();
        for slot in matched.iter().flat_map(|rule| &rule.outcome.required_slots) {
            match slots.iter_mut().find(|known| known.slot_id == slot.slot_id) {
                None => slots.push(slot.clone()),
                Some(known) if known.view_kind == slot.view_kind => known.tighten(slot),
                // No command stores rules whose slots disagree about a view.
                Some(_) => return Err(Stop::Stall),
            }
        }
        slots.sort_by_cached_key(|slot| collation(&slot.slot_id));
        let photos = matched.iter().map(|rule| rule.outcome.minimum_photo_count);
        let requirements = Requirements {
            minimum_photo_count: photos
                .max()
                .unwrap_or(0)
                .max(u32::try_from(slots.len()).map_err(|_| Stop::Stall)?),
            required_slots: slots,
            seller_trust_requirements: matched
                .iter()
                .filter_map(|rule| {
                    let trust = rule.outcome.seller_trust.clone()?;
                    Some(SellerTrust {
                        rule_id: rule.rule_id.clone(),
                        satisfaction: trust.satisfaction,
                        minimum_review_count: trust.minimum_review_count,
                        accepted_badge_keys: trust.accepted_badge_keys,
                    })
                })
                .collect(),
            buyer_acknowledgment: matched
                .iter()
                .map(|rule| rule.outcome.buyer_acknowledgment)
                .find(|posture| *posture == Acknowledgment::Required)
                .unwrap_or(Acknowledgment::None),
        };
        Ok(Some(Asked {
            matched,
            requirements,
        }))
    }

    /// `resolveListingEvidenceRequirements`: what [`Self::asks`] tells, as a listing stores it at `now`.
    pub fn snapshot(
        &self,
        document: &Document,
        facts: &Facts<'_>,
        now: &str,
    ) -> Result<Option<Snapshot>, Stop> {
        let Some(asked) = self.asks(facts)? else {
            return Ok(None);
        };
        let rules = asked.rules();
        let Asked {
            matched,
            requirements,
        } = asked;
        let mut codes: Vec<&str> = Vec::new();
        for rule in &matched {
            if !codes.contains(&rule.explanation_code.as_str()) {
                codes.push(&rule.explanation_code);
            }
        }
        let mut stored = json!({
            "policyId": document.id,
            "policyVersion": document.version,
            "policyHash": self.hash()?,
            "matchedRuleIds": rules,
            "requirements": requirements,
            "explanationCodes": codes,
        });
        stored["requirementHash"] = hash(&stored)?.into();
        stored["evaluatedAt"] = now.into();
        let certificates = matched
            .iter()
            .filter_map(|rule| rule.outcome.certificate_number);
        Ok(Some(Snapshot {
            requirements,
            certificates: certificates.collect(),
            stored,
        }))
    }
}

impl Rule {
    fn normal(&self) -> bool {
        let selector = &self.selector;
        let lists = [
            &selector.catalog_item_ids,
            &selector.product_ids,
            &selector.blueprint_ids,
            &selector.category_ids,
            &selector.seller.badge_keys,
            &selector.seller.risk_levels,
        ];
        let trust = self.outcome.seller_trust.as_ref();
        let options = selector.options.iter();
        lists.into_iter().all(|values| list(values))
            && trust.is_none_or(|trust| list(&trust.accepted_badge_keys))
            && ordered(options.map(|o| collation(&format!("{}:{}", o.dimension_id, o.option_id))))
            && selector.price_band.as_ref().is_none_or(|band| {
                money(band.minimum_amount.as_ref()) && money(band.maximum_amount.as_ref())
            })
            && plain(&self.explanation_code)
            && self.outcome.required_slots.iter().all(|slot| {
                collation(&slot.slot_id).is_some() && plain(&slot.slot_id) && plain(&slot.view_kind)
            })
    }
}

fn shares(wanted: &[String], held: &[String]) -> bool {
    wanted.is_empty() || wanted.iter().any(|id| held.contains(id))
}

impl Selector {
    /// What the incumbent checks before it reads the listing's options.
    fn names(&self, facts: &Facts<'_>) -> bool {
        let named = |ids: &[String], id: Option<&str>| {
            ids.is_empty() || id.is_some_and(|id| ids.iter().any(|known| known == id))
        };
        named(&self.catalog_item_ids, Some(facts.catalog_item))
            && named(&self.product_ids, Some(facts.product))
            && named(&self.blueprint_ids, facts.blueprint)
            && shares(&self.category_ids, facts.categories)
    }

    /// `listingEvidenceRuleMatches`.
    fn matches(&self, facts: &Facts<'_>, price: u64) -> bool {
        let bound = |amount: fn(&Band) -> &Option<String>| {
            self.price_band
                .as_ref()
                .and_then(|band| amount(band).as_deref())
                .and_then(cents)
        };
        let selected = facts.options.unwrap_or_default();
        self.names(facts)
            && self.options.iter().all(|wanted| {
                let wanted = (wanted.dimension_id.as_str(), wanted.option_id.as_str());
                selected.contains(&wanted)
            })
            && self.graded_item.is_none_or(|graded| graded == facts.graded)
            && bound(|band| &band.minimum_amount).is_none_or(|least| price >= least)
            && bound(|band| &band.maximum_amount).is_none_or(|limit| price < limit)
            && self
                .seller
                .minimum_review_count
                .is_none_or(|least| facts.reviews >= i64::from(least))
            && shares(&self.seller.badge_keys, facts.badges)
            && self.seller.risk_levels.is_empty()
    }
}

impl Slot {
    /// The stricter of two rules' limits on one slot.
    fn tighten(&mut self, other: &Self) {
        self.minimum_width_pixels = self.minimum_width_pixels.max(other.minimum_width_pixels);
        self.minimum_height_pixels = self.minimum_height_pixels.max(other.minimum_height_pixels);
        // None is no limit, the loosest age and not the strictest.
        self.maximum_age_hours = self
            .maximum_age_hours
            .map(Reverse)
            .max(other.maximum_age_hours.map(Reverse))
            .map(|Reverse(hours)| hours);
    }
}

/// `contentHash`: SHA-256 of the value with each object's members in order.
pub fn hash(value: &Value) -> Result<String, Stop> {
    let mut text = String::new();
    canonical(value, &mut text).ok_or(Stop::Stall)?;
    let digest = Sha256::digest(text.as_bytes());
    let hex: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    Ok(format!("sha256:{hex}"))
}

/// `stableStringify`.
fn canonical(value: &Value, out: &mut String) -> Option<()> {
    match value {
        Value::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                canonical(item, out)?;
            }
            out.push(']');
        }
        Value::Object(members) => {
            let mut members: Vec<_> = members.iter().collect();
            members.sort_by_cached_key(|(name, _)| collation(name));
            out.push('{');
            for (index, (name, member)) in members.into_iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                collation(name)?;
                out.push_str(&js::stringify(&json!(name)));
                out.push(':');
                canonical(member, out)?;
            }
            out.push('}');
        }
        scalar => out.push_str(&js::stringify(scalar)),
    }
    Some(())
}
