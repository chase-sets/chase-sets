//! Accepts a set that was proposed because the Catalog had no record of it: onto a record there is,
//! or onto one made of what the proposal says. `provider-scope-discovery/api/route.ts` and
//! `proposal-acceptance.ts`. `creating.rs` accepts many at once.

use crate::{
    NAME, Stop,
    authored::{Kind as _, Written},
    command::{Commands, Event, Record, Status, not_stored},
    keys::{self, Open},
    references::{ReferenceRecord, record_created},
    repointing, sent,
};
use chase_sets_api_mounts::{Answer, Body, Failed};
use chase_sets_catalog_provider_scope_refresh_runner::{
    scope::{Domain, Kind, UNQUALIFIED},
    text,
};
use chase_sets_catalog_set_keys::{RECORDS, Reads};
use chase_sets_event_store::{Pool, StoreError, Stored, Type, column, read_stream};
use http::StatusCode;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::{
    collections::{HashMap, HashSet},
    time::Instant,
};

pub const ACCEPT: &str =
    "/api/catalog/provider-scope-discovery/canonical-scope-record-proposals/{proposalId}/accept";

/// What every code of a [`Reason`] begins with.
pub const REASONS: &str = "scope_record_proposal_";

/// Why a proposal is not accepted.
pub struct Reason(StatusCode, pub &'static str, &'static str);

const MISSING: Reason = Reason(
    StatusCode::NOT_FOUND,
    "scope_record_proposal_not_found",
    "No canonical Scope Record proposal has that id.",
);
const REJECTED: Reason = Reason(
    StatusCode::CONFLICT,
    "scope_record_proposal_rejected",
    "This canonical Scope Record proposal was rejected and cannot be accepted.",
);
const ELSEWHERE: Reason = Reason(
    StatusCode::CONFLICT,
    "scope_record_proposal_accepted_elsewhere",
    "This canonical Scope Record proposal was already accepted onto a different Scope Record.",
);
const CANDIDATES: Reason = Reason(
    StatusCode::CONFLICT,
    "scope_record_proposal_candidates_exist",
    "Existing Scope Records may already be this proposal. Bind the proposal to one of them instead of creating another.",
);
const NO_LINE: Reason = Reason(
    StatusCode::CONFLICT,
    "scope_record_proposal_product_line_missing",
    "The product domain's contract product line is not an active Scope Record, so it cannot be the default parent.",
);
const KEY: Reason = Reason(
    StatusCode::CONFLICT,
    "scope_record_proposal_key_unavailable",
    "The Reference Record key for this proposal is empty or already used by another record of that type.",
);
const HISTORY: Reason = Reason(
    StatusCode::CONFLICT,
    "scope_record_proposal_reference_history_conflict",
    "The Reference Record history for this proposal does not match the record this acceptance would author.",
);
pub const BUSY: Reason = Reason(
    StatusCode::CONFLICT,
    "scope_record_proposal_creation_busy",
    "Another request is creating Scope Records. Nothing was changed. Try again in a moment.",
);
const TARGET: Reason = Reason(
    StatusCode::UNPROCESSABLE_ENTITY,
    "scope_record_proposal_bind_target_ineligible",
    "The bind target must be an active or draft Scope Record with the proposal's product domain, scope kind and language edition.",
);
const KIND: Reason = Reason(
    StatusCode::UNPROCESSABLE_ENTITY,
    "scope_record_proposal_kind_not_creatable",
    "Only series and the product domain's leaf scope kind can be created from a proposal.",
);
const FIELD: Reason = Reason(
    StatusCode::UNPROCESSABLE_ENTITY,
    "scope_record_proposal_field_not_fillable",
    "A request value can only fill a field the proposal lacks.",
);
const PARENT: Reason = Reason(
    StatusCode::UNPROCESSABLE_ENTITY,
    "scope_record_proposal_parent_ineligible",
    "The parent must be an active product line or series Scope Record of the proposal's product domain.",
);
const ATTRIBUTE: Reason = Reason(
    StatusCode::UNPROCESSABLE_ENTITY,
    "scope_record_proposal_attribute_missing",
    "A required Scope Record attribute is missing after the request values are applied.",
);

pub const NEVER_PRINTED: Reason = Reason(
    StatusCode::CONFLICT,
    "scope_record_proposal_never_printed",
    "This set belongs to the Pokemon TCG Pocket app and was never printed, so nobody can sell its cards.",
);
pub const PROVIDER_STOPPED: Reason = Reason(
    StatusCode::CONFLICT,
    "scope_record_proposal_provider_stopped",
    "Requests to TCGdex are stopped, so this set's date and code could not be read. Nothing was changed.",
);
pub const PROVIDER_UNAVAILABLE: Reason = Reason(
    StatusCode::CONFLICT,
    "scope_record_proposal_provider_unavailable",
    "TCGdex gave no usable answer for this set. Nothing was changed. Try again later.",
);
pub const NOT_LISTED: Reason = Reason(
    StatusCode::CONFLICT,
    "scope_record_proposal_set_not_listed",
    "TCGdex no longer lists this set under the id we know. Nothing was changed. To create it anyway, enter both its code and release date.",
);

impl Reason {
    /// What a caller is told of it.
    pub fn told(&self, details: &Value) -> Value {
        json!({ "code": self.1, "message": self.2, "details": details })
    }

    fn with(&self, details: Value) -> Stop {
        Stop::Told(Answer::new(self.0, json!({ "error": self.told(&details) })))
    }
}

/// `CanonicalScopeRecordProposalAcceptRequest`
#[derive(Debug, PartialEq)]
pub enum Asked {
    Bind(String),
    Create(Given),
}

/// What a caller adds to a proposal.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Given {
    parent: Option<String>,
    pub released: Option<String>,
    pub code: Option<String>,
}

impl Asked {
    /// `parseScopeRecordProposalAcceptRequest`: one of the two and nothing it does not know.
    pub fn read(sent: &Value) -> Option<Self> {
        let mut modes = sent.as_object()?.iter();
        let (mode, given) = modes.next()?;
        let given = given.as_object().filter(|_| modes.next().is_none())?;
        let only = |names: &[&str]| given.keys().all(|name| names.contains(&name.as_str()));
        // Something that is there has to be text, and not only blanks.
        let text = |name| match given.get(name) {
            None | Some(Value::Null) => Some(None),
            Some(value) => value.as_str().and_then(text::filled).map(Some),
        };
        match mode.as_str() {
            "bind" if only(&["scopeRecordId"]) => {
                text("scopeRecordId")?.map(|scope| Self::Bind(scope.into()))
            }
            "create" if only(&["parentScopeRecordId", "releaseDate", "officialSetCode"]) => {
                let released = text("releaseDate")?;
                if released.is_some_and(|day| text::days(day).is_none()) {
                    return None;
                }
                Some(Self::Create(Given {
                    parent: text("parentScopeRecordId")?.map(str::to_owned),
                    released: released.map(str::to_owned),
                    code: text("officialSetCode")?.map(str::to_owned),
                }))
            }
            _ => None,
        }
    }
}

fn unclear() -> Answer {
    Answer::error(
        StatusCode::BAD_REQUEST,
        "scope_record_proposal_accept_invalid_request",
        r#"Send exactly one mode: "bind" with a scopeRecordId, or "create" with optional parentScopeRecordId, releaseDate (YYYY-MM-DD) and officialSetCode."#,
    )
}

/// A proposed set, in the form it is answered in.
#[derive(Debug)]
pub struct Proposal {
    pub told: Value,
    pub domain: Domain,
    pub kind: Kind,
}

impl Proposal {
    pub fn read(told: Value) -> Result<Self, Failed> {
        let named = |name: &str| told[name].as_str().unwrap_or_default();
        let read = Domain::named(named("productDomain")).zip(Kind::named(named("scopeKind")));
        let (domain, kind) = read.ok_or_else(|| Failed("a proposal is of no game".into()))?;
        Ok(Self { told, domain, kind })
    }

    /// A text it always has.
    pub fn text(&self, name: &str) -> &str {
        self.told[name].as_str().unwrap_or_default()
    }

    pub fn id(&self) -> &str {
        self.text("proposalId")
    }

    /// The record it was accepted onto.
    fn accepted_onto(&self) -> Option<&str> {
        let onto = self.told["acceptedScopeRecordId"].as_str();
        onto.filter(|_| self.text("reviewStatus") == "accepted")
    }

    fn languages(&self) -> Vec<&str> {
        let languages = self.told["languageEditions"].as_array();
        let languages = languages.into_iter().flatten();
        languages.filter_map(Value::as_str).collect()
    }

    /// What providers said of it.
    pub fn evidence(&self) -> impl Iterator<Item = &Value> {
        let evidence = self.told["evidence"].as_object();
        evidence.into_iter().flat_map(Map::values)
    }

    /// `fill`: what a caller adds has to be missing, or the same.
    fn fill(&self, name: &str, given: Option<&str>) -> Result<Option<String>, Stop> {
        let has = self.told[name].as_str();
        if given.is_some() && has.is_some() && given != has {
            return Err(FIELD.with(json!({ "proposalId": self.id(), "field": name })));
        }
        Ok(given.or(has).map(str::to_owned))
    }
}
/// `toProposalRecord` of rows.
macro_rules! proposal {
    ($rows:literal $(, $extra:literal)?) => {
        concat!(
            r#"SELECT row_to_json(proposal) FROM (
                SELECT proposal_id AS "proposalId", scope_record_id AS "scopeRecordId",
                       product_domain AS "productDomain", scope_kind AS "scopeKind", name,
                       normalized_name AS "normalizedName", official_set_code AS "officialSetCode",
                       to_char(release_date, 'YYYY-MM-DD') AS "releaseDate",
                       language_editions AS "languageEditions",
                       parent_external_ids AS "parentExternalIds",
                       review_status AS "reviewStatus",
                       accepted_scope_record_id AS "acceptedScopeRecordId", evidence,
                       to_char(first_proposed_at AT TIME ZONE 'UTC',
                               'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "firstProposedAt",
                       to_char(updated_at AT TIME ZONE 'UTC',
                                'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "updatedAt""#,
            $($extra,)?
            " FROM ",
            $rows,
            ") AS proposal"
        )
    };
}

const PROPOSAL: &str = proposal!("catalog_scope_record_proposals WHERE proposal_id = $1");

/// `listScopeRecordProposalsById`
const PROPOSALS: &str = proposal!(
    "catalog_scope_record_proposals p WHERE proposal_id = ANY($1)",
    r#",
      (SELECT jsonb_agg(DISTINCT jsonb_build_object(
               'unitKey', newer.unit_key, 'languageCode', newer.language_code,
               'previousId', prior.external_id, 'setId', newer.external_id,
               'observationHash', newer.observation_hash, 'parents', newer.parents)) -> 0
        FROM jsonb_each(p.evidence) AS seen(key, data)
        JOIN catalog_provider_scope_observations prior
          ON prior.provider_key = 'tcgdex' AND prior.unit_key = seen.data->>'unitKey'
         AND prior.scope_kind = p.scope_kind AND prior.external_id = seen.data->>'externalId'
         AND prior.language_code = 'en' AND coalesce(nullif(seen.data->>'languageCode', ''), 'en') = 'en'
        JOIN catalog_provider_scope_observations newer
          ON newer.provider_key = prior.provider_key AND newer.unit_key = prior.unit_key
         AND newer.scope_kind = prior.scope_kind AND newer.language_code = prior.language_code
         AND newer.label = prior.label AND newer.external_id <> prior.external_id
         AND newer.scanned_at > prior.scanned_at
       WHERE p.review_status = 'proposed' AND p.product_domain = 'pokemon' AND p.scope_kind = 'expansion'
         AND seen.data->>'providerKey' = 'tcgdex' AND seen.data->>'label' = p.name AND prior.label = p.name
      HAVING count(DISTINCT (prior.unit_key, prior.language_code, prior.external_id, newer.external_id)) = 1) AS "renamedSet" "#
);

/// Those of some proposals there are.
pub async fn all(db: &Pool, ids: &[&str]) -> Result<Vec<Proposal>, Stop> {
    let mut session = db.session().await?;
    let rows = session
        .query(PROPOSALS, &[(&ids, Type::TEXT_ARRAY)])
        .await?;
    drop(session);
    let read = |row| Ok(Proposal::read(column(row, 0)?)?);
    rows.iter().map(read).collect()
}

/// `markCanonicalScopeRecordProposalAccepted`: one that was decided about meanwhile stays as it is.
const MARK: &str = concat!(
    "WITH accepted AS (
         UPDATE catalog_scope_record_proposals
         SET review_status = 'accepted', accepted_scope_record_id = $2, updated_at = now(),
             evidence = evidence || $3::text::jsonb
         WHERE proposal_id = $1 AND review_status = 'proposed'
         RETURNING *
     ) ",
    proposal!("accepted")
);

/// A record a proposal is accepted onto, or the parent of a new one.
const SCOPE: &str = "SELECT jsonb_build_object(
         'referenceRecordId', reference_record_id, 'productDomain', product_domain,
         'scopeKind', scope_kind, 'lifecycleStatus', lifecycle_status,
         'languageEditions', language_editions)
     FROM catalog_scope_records WHERE scope_record_id = $1";

/// The product line of a game.
const LINE: &str = "SELECT to_jsonb(reference_record_id)
     FROM catalog_scope_records
     WHERE product_domain = $1 AND scope_kind = 'product-line'
       AND reference_record_key = $2 AND lifecycle_status = 'active'";

/// The records a proposal could be of, but for the one it would create.
const KNOWN: &str = r#"SELECT row_to_json(scope) FROM (
         SELECT scope_record_id AS "scopeRecordId", reference_record_id AS "referenceRecordId",
                reference_record_key AS key, name, official_set_code AS "officialSetCode",
                language_editions AS "languageEditions", lifecycle_status AS "lifecycleStatus",
                product_domain AS "productDomain", scope_kind AS "scopeKind"
         FROM catalog_scope_records
         WHERE product_domain = $1 AND scope_kind = $2
           AND lifecycle_status IN ('draft', 'active') AND scope_record_id <> $3
     ) AS scope ORDER BY scope."scopeRecordId" ASC"#;

/// `listUnprojectedAcceptedScopes`, and how far the events of each have come.
const UNPROJECTED: &str = "SELECT jsonb_build_object(
         'id', accepted.id, 'productDomain', accepted.product_domain,
         'scopeKind', accepted.scope_kind,
         'version', (SELECT max(events.stream_version) FROM event_store_events AS events
                     WHERE events.stream_id = $1 || accepted.id))
     FROM (
         SELECT DISTINCT proposals.accepted_scope_record_id AS id, proposals.product_domain,
                proposals.scope_kind
         FROM catalog_scope_record_proposals AS proposals
         WHERE proposals.review_status = 'accepted'
           AND proposals.accepted_scope_record_id IS NOT NULL
           AND (NOT EXISTS (
                    SELECT 1 FROM catalog_scope_records AS scopes
                    WHERE scopes.scope_record_id = proposals.accepted_scope_record_id
                ) OR NOT EXISTS (
                    SELECT 1 FROM catalog_reference_records AS records
                    WHERE records.reference_record_id = proposals.accepted_scope_record_id
                ))
     ) AS accepted
     ORDER BY accepted.id ASC";

/// Another record that has a key.
const HOLDER: &str = "SELECT jsonb_build_object(
         'id', records.reference_record_id, 'domain', scopes.product_domain)
     FROM catalog_reference_records AS records
     LEFT JOIN catalog_scope_records AS scopes
       ON scopes.reference_record_id = records.reference_record_id
     WHERE records.type_key = ANY(string_to_array($1, ','))
       AND records.key = $2 AND records.reference_record_id <> $3
     LIMIT 1";

/// A record a proposal could be of. One that the read models do not show yet is made of its events.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Known {
    scope_record_id: String,
    reference_record_id: String,
    key: String,
    name: String,
    official_set_code: Option<String>,
    language_editions: Value,
    lifecycle_status: String,
    product_domain: String,
    scope_kind: String,
}

impl Known {
    /// `unprojectedScope`. None for one without a key.
    fn written(id: &str, row: &Value, record: &Written<ReferenceRecord>) -> Option<Self> {
        let named = |name: &str| row[name].as_str().map(str::to_owned);
        let nothing = Value::Null;
        let name = record.said("name").unwrap_or(&nothing);
        let locale = name["defaultLocale"].as_str().unwrap_or_default();
        let attributes = record.said("attributes").unwrap_or(&nothing);
        let codes = ["official-set-code", "set-code", "abbreviation"];
        let mut codes = codes.iter().filter_map(|name| attributes[*name].as_str());
        let editions = attributes["language-editions"].as_array();
        let editions = editions.into_iter().flatten().filter_map(Value::as_str);
        Some(Self {
            scope_record_id: id.into(),
            reference_record_id: id.into(),
            key: Some(record.text("key"))
                .filter(|key| !key.is_empty())?
                .into(),
            name: name["values"][locale].as_str().unwrap_or_default().into(),
            official_set_code: codes.find_map(text::filled).map(str::to_owned),
            language_editions: text::list(editions).into(),
            lifecycle_status: json!(record.status).as_str()?.into(),
            product_domain: named("productDomain")?,
            scope_kind: named("scopeKind")?,
        })
    }

    fn languages(&self) -> Vec<String> {
        languages(&self.language_editions)
    }
}

/// `stringList`
fn languages(editions: &Value) -> Vec<String> {
    let editions = editions.as_array().into_iter().flatten();
    editions.filter_map(Value::as_str).map(text::key).collect()
}

/// `scopeValueIdentityKeys`
fn identities<'a>(values: impl IntoIterator<Item = &'a str>) -> HashSet<String> {
    let values = values.into_iter();
    let keys = values.flat_map(|value| [text::match_key(value), text::identifier_key(value)]);
    keys.filter(|key| !key.is_empty()).collect()
}

/// `listCreateCandidates`: records that have an id or a code of the proposal, or its name, and none
/// of whose languages says that they are another edition. Names are compared for English only,
/// because the letters they are compared by are Latin.
fn candidates(proposal: &Proposal, code: Option<&str>, known: &[Known]) -> Vec<Value> {
    let external = proposal.evidence();
    let external = external.filter_map(|said| said["externalId"].as_str());
    let of_proposal = identities(code.into_iter().chain(external));
    let editions = proposal.languages();
    let is_english = editions.iter().all(|language| *language == UNQUALIFIED);
    let name = Some(text::match_key(proposal.text("name")));
    let name = name.filter(|name| is_english && !name.is_empty());
    let candidates = known.iter().filter_map(|scope| {
        let ids = [
            &scope.scope_record_id,
            &scope.reference_record_id,
            &scope.key,
        ];
        let ids = ids.into_iter().chain(&scope.official_set_code);
        let matched_by = if !identities(ids.map(String::as_str)).is_disjoint(&of_proposal) {
            "identity"
        } else if name == Some(text::match_key(&scope.name)) {
            "normalized-name"
        } else {
            return None;
        };
        let languages = scope.languages();
        let overlaps = |language: &String| editions.contains(&language.as_str());
        (languages.is_empty() || languages.iter().any(overlaps)).then(|| {
            json!({
                "scopeRecordId": scope.scope_record_id,
                "name": scope.name,
                "officialSetCode": scope.official_set_code,
                "languageEditions": languages,
                "lifecycleStatus": scope.lifecycle_status,
                "matchedBy": matched_by,
            })
        })
    });
    candidates.collect()
}

/// `bindTargetRefusal`: why a proposal cannot be accepted onto a record.
fn unsuited(proposal: &Proposal, scope: Option<&Value>) -> Option<&'static str> {
    let Some(scope) = scope else {
        return Some("missing");
    };
    let is_live = ["active", "draft"]
        .iter()
        .any(|one| scope["lifecycleStatus"] == *one);
    let editions = languages(&scope["languageEditions"]);
    let mut wanted = proposal.languages();
    let has = |wanted: &str| editions.iter().any(|language| language == wanted);
    let has_languages = if proposal.domain.by_edition() {
        if wanted.is_empty() {
            wanted.push(UNQUALIFIED);
        }
        let is_plain = editions.is_empty();
        wanted
            .iter()
            .all(|one| has(one) || (is_plain && *one == UNQUALIFIED))
    } else {
        editions.is_empty() || wanted.iter().all(|one| has(one))
    };
    if !is_live {
        Some("lifecycle")
    } else if scope["productDomain"] != proposal.text("productDomain") {
        Some("product-domain")
    } else if scope["scopeKind"] != proposal.text("scopeKind") {
        Some("scope-kind")
    } else {
        (!has_languages).then_some("language-editions")
    }
}

/// `acceptedReferenceRecordIdForProposal`
fn record_id(proposal: &str) -> String {
    format!("ref_{}", &text::sha256(proposal)[..26])
}

/// `acceptedReferenceRecordKey`: empty where neither the code nor the name has a letter to use.
fn record_key(code: Option<&str>, name: &str, languages: &[&str]) -> String {
    let slug = |text: &str| text::match_key(text).replace(' ', "-");
    let base = [slug(code.unwrap_or_default()), slug(name)];
    let Some(base) = base.into_iter().find(|base| !base.is_empty()) else {
        return String::new();
    };
    let languages = languages.iter().map(|language| slug(language));
    let parts = languages.filter(|language| !language.is_empty());
    std::iter::once(base)
        .chain(parts)
        .collect::<Vec<_>>()
        .join("-")
}

/// `productLineReferenceRecordKey`
fn line(domain: Domain) -> &'static str {
    match domain {
        Domain::Pokemon => "pokemon-trading-card-game",
        Domain::Magic => "magic-the-gathering",
        Domain::Yugioh => "yu-gi-oh-official-card-game",
        Domain::OnePiece => "one-piece-card-game",
        Domain::Lorcana => "disney-lorcana",
    }
}
/// The record a proposal becomes.
struct Plan {
    id: String,
    /// Its key, then the one it gets where a set of another game has that.
    keys: [String; 2],
    parent: String,
    attributes: Value,
}

/// `requiredLeafAttributeKeys`, and what a set has to say for each of them.
const REQUIRED: [&str; 3] = ["release-date", "official-set-code", "language-editions"];

impl Plan {
    fn of(
        proposal: &Proposal,
        id: &str,
        parent: String,
        released: Option<&str>,
        code: Option<&str>,
    ) -> Result<Self, Stop> {
        let languages = proposal.languages();
        let told = [
            released.map(Value::from),
            code.map(Value::from),
            (!languages.is_empty()).then(|| json!(languages)),
        ];
        let told = REQUIRED.into_iter().zip(told);
        if proposal.kind == proposal.domain.leaf()
            && let Some((missing, _)) = told.clone().find(|(_, value)| value.is_none())
        {
            let details = json!({ "proposalId": proposal.id(), "attributeKey": missing });
            return Err(ATTRIBUTE.with(details));
        }
        let told = told.filter_map(|(name, value)| Some((name.to_owned(), value?)));
        let key = record_key(code, proposal.text("name"), &languages);
        Ok(Self {
            id: id.into(),
            keys: [format!("{}-{key}", proposal.domain.as_str()), key],
            parent,
            attributes: Value::Object(told.collect()),
        })
    }

    /// `historyRepresentsPlan`: whether a record that an earlier try left is this one.
    fn is(&self, record: &Written<ReferenceRecord>, kind: Kind) -> bool {
        let parents = record.said("relationships").and_then(Value::as_array);
        let parents = parents.into_iter().flatten();
        let mut parents = parents.filter(|one| one["relationshipType"] == "part-of");
        record.text("typeKey") == kind.as_str()
            && self.keys.iter().any(|key| key == record.text("key"))
            && matches!(record.status, Status::Draft | Status::Active)
            && parents
                .next()
                .is_some_and(|one| one["referenceId"] == self.parent)
            && parents.next().is_none()
    }
}

/// `isLegalReferenceRecordTransition`: the record after one more event. None for an event that no
/// command could have written there.
fn follow(
    now: Option<Written<ReferenceRecord>>,
    id: &str,
    kind: &str,
    payload: &Value,
) -> Option<Written<ReferenceRecord>> {
    let events = ReferenceRecord::EVENTS;
    let is_of_it = payload["referenceRecordId"] == id;
    let is_lawful = match now.as_ref().map(|now| now.status) {
        None => kind == events.created && is_of_it,
        Some(_) if ReferenceRecord::BESIDE.contains(&kind) => is_of_it,
        Some(status) if kind == events.revised => status != Status::Archived,
        Some(Status::Draft) => kind == events.published,
        Some(Status::Active) => kind == events.deprecated,
        Some(Status::Deprecated) => kind == events.archived,
        Some(Status::Archived) => false,
    };
    is_lawful.then(|| Written::after(now, kind, payload))?
}

/// A record as its events have it.
struct History {
    now: Option<Written<ReferenceRecord>>,
    version: i64,
}

impl History {
    /// None for events that cannot follow each other.
    async fn on(open: &mut Open, id: &str) -> Result<Option<Self>, StoreError> {
        let events = read_stream(&mut open.0, &format!("{RECORDS}{id}"), usize::MAX).await?;
        let now = events.iter().try_fold(None, |now, event| {
            follow(now, id, &event.kind, &event.payload).map(Some)
        });
        let version = events.last().map_or(0, |event| event.version);
        Ok(now.map(|now| Self { now, version }))
    }
}

async fn find(open: &mut Open, id: &str) -> Result<Option<Proposal>, Stop> {
    let rows = open.rows(PROPOSAL, &[id]).await?;
    Ok(rows.into_iter().next().map(Proposal::read).transpose()?)
}

fn unread() -> Failed {
    Failed("a row is not as it was asked for".into())
}

/// What was made of the events of records that the read models do not show yet, by their ids, each
/// with the version it was read at.
type Folded = HashMap<String, (Option<i64>, Option<Known>)>;

/// `readUnprojectedScopes`. The events of a record that `folded` has are read again only if there are
/// more by now.
async fn unprojected(open: &mut Open, folded: &mut Folded) -> Result<Vec<Known>, Stop> {
    let mut known = Vec::new();
    for row in open.rows(UNPROJECTED, &[RECORDS]).await? {
        let id = row["id"].as_str().ok_or_else(unread)?;
        let version = row["version"].as_i64();
        let scope = match folded.get(id) {
            Some((seen, scope)) if *seen == version => scope.clone(),
            _ => {
                let record = History::on(open, id).await?.and_then(|history| history.now);
                let scope = record.and_then(|record| Known::written(id, &row, &record));
                folded.insert(id.into(), (version, scope.clone()));
                scope
            }
        };
        known.extend(scope);
    }
    Ok(known)
}

/// `resolveCreateParent`
async fn parent(open: &mut Open, proposal: &Proposal, given: Option<&str>) -> Result<String, Stop> {
    let domain = proposal.domain.as_str();
    let Some(given) = given else {
        let lines = open.rows(LINE, &[domain, line(proposal.domain)]).await?;
        return match lines.as_slice() {
            [Value::String(line)] => Ok(line.clone()),
            _ => Err(NO_LINE.with(json!({
                "productDomain": domain,
                "referenceRecordKey": line(proposal.domain),
            }))),
        };
    };
    let found = open.rows(SCOPE, &[given]).await?;
    let found = found.first().filter(|scope| {
        let kinds = [Kind::ProductLine, Kind::Series].map(Kind::as_str);
        scope["productDomain"] == domain
            && scope["lifecycleStatus"] == "active"
            && kinds.iter().any(|kind| scope["scopeKind"] == *kind)
    });
    let id = found.and_then(|scope| scope["referenceRecordId"].as_str());
    id.map(str::to_owned)
        .ok_or_else(|| PARENT.with(json!({ "parentScopeRecordId": given })))
}

/// `findKeyHolder`: another record that has a key, and its game. Sets and expansions share their
/// keys.
async fn holder(
    open: &mut Open,
    kind: Kind,
    key: &str,
    id: &str,
    new: &[Known],
) -> Result<Option<(String, Option<String>)>, Stop> {
    let types = match kind {
        Kind::Expansion | Kind::Set => "expansion,set",
        kind => kind.as_str(),
    };
    let has_it = |scope: &&Known| {
        let is_of_type = types.split(',').any(|of| of == scope.scope_kind);
        is_of_type && scope.key == key && scope.reference_record_id != id
    };
    if let Some(new) = new.iter().find(has_it) {
        let domain = Some(new.product_domain.clone());
        return Ok(Some((new.reference_record_id.clone(), domain)));
    }
    let rows = open.rows(HOLDER, &[types, key, id]).await?;
    let Some(holder) = rows.first() else {
        return Ok(None);
    };
    let id = holder["id"].as_str().ok_or_else(unread)?;
    Ok(Some((
        id.into(),
        holder["domain"].as_str().map(str::to_owned),
    )))
}

/// `availableKeyForCreate`
async fn available<'a>(
    open: &mut Open,
    proposal: &Proposal,
    plan: &'a Plan,
    new: &[Known],
) -> Result<&'a str, Stop> {
    let [with_game, key] = &plan.keys;
    let refused = |key: &str, more: Value| {
        let mut details = json!({ "proposalId": proposal.id(), "referenceRecordKey": key });
        for (name, value) in more.as_object().into_iter().flatten() {
            details[name] = value.clone();
        }
        Err(KEY.with(details))
    };
    let taken =
        |key: &str, id: String| refused(key, json!({ "reason": "taken", "referenceRecordId": id }));
    if key.is_empty() {
        return refused(key, json!({ "reason": "empty" }));
    }
    let Some((id, domain)) = holder(open, proposal.kind, key, &plan.id, new).await? else {
        return Ok(key);
    };
    if domain.is_none_or(|domain| domain == proposal.domain.as_str()) {
        return taken(key, id);
    }
    match holder(open, proposal.kind, with_game, &plan.id, new).await? {
        Some((id, _)) => taken(with_game, id),
        None => Ok(with_game),
    }
}

/// What was settled in one transaction.
struct Settled {
    proposal: Proposal,
    /// The record it is accepted onto.
    scope: String,
    /// What was made of that record, where a caller asked for a new one.
    record: Value,
    stored: Vec<Stored>,
}

/// The lease that every creation of a set takes, for one proposal after another.
#[derive(Default)]
pub struct Turn {
    /// Held already, for the next of them.
    open: Option<Open>,
    /// Nobody waits for it after that.
    until: Option<Instant>,
    folded: Folded,
}

impl Turn {
    /// Has the lease from the start. None if others had it all the time.
    pub async fn first(db: &Pool, until: Instant) -> Result<Option<Self>, Stop> {
        let open = keys::lease(db, keys::WAIT).await?;
        Ok(open.map(|open| Self {
            open: Some(open),
            until: Some(until),
            folded: Folded::new(),
        }))
    }

    async fn lease(&mut self, db: &Pool) -> Result<Open, Stop> {
        if let Some(open) = self.open.take() {
            return Ok(open);
        }
        let left = self
            .until
            .map(|until| until.saturating_duration_since(Instant::now()));
        let wait = left.map_or(keys::WAIT, |left| left.min(keys::WAIT));
        let open = keys::lease(db, wait).await?;
        open.ok_or_else(|| BUSY.with(json!({})))
    }

    /// Gives back a lease that nothing was created under.
    pub async fn end(self) {
        if let Some(mut open) = self.open {
            // A connection that cannot roll back is closed, which does.
            let _ = open.0.rollback().await;
        }
    }
}

/// What became of a proposal that was accepted.
pub struct Accepted {
    mode: &'static str,
    pub proposal: Proposal,
    /// The record it is accepted onto.
    pub scope: String,
    record: Value,
    /// What became of each name a provider has for it.
    pub mappings: Value,
}

impl Accepted {
    /// Whether the record was made, or published, by this.
    pub fn is_new(&self) -> bool {
        self.record["created"] == true || self.record["published"] == true
    }
}

impl From<Accepted> for Answer {
    fn from(accepted: Accepted) -> Self {
        Self::ok(json!({
            "mode": accepted.mode,
            "scopeRecordId": accepted.scope,
            "proposal": accepted.proposal.told,
            "referenceRecord": accepted.record,
            "mappings": accepted.mappings,
        }))
    }
}

/// Whether someone else wrote to a stream first.
/// A COMMIT that nobody answered counts as that too: what is stored is looked at again, and is not stored twice.
pub fn is_overtaken(stop: &Stop) -> bool {
    matches!(stop, Stop::Told(told) if told.body["error"]["code"] == "conflict")
}

pub struct Accept<'a> {
    pub commands: &'a Commands<'a>,
    pub id: &'a str,
    pub asked: &'a Asked,
    pub tcgdex_creation: Option<&'a Value>,
}

impl Accept<'_> {
    /// `acceptCanonicalScopeRecordProposal`. Where someone else wrote to one of the streams, what
    /// there is now decides.
    pub async fn carry_out(&self, turn: &mut Turn) -> Result<Accepted, Stop> {
        match self.once(turn).await {
            Err(stop) if is_overtaken(&stop) => self.once(turn).await,
            accepted => accepted,
        }
    }

    /// `acceptOnce`. A new record and the acceptance are written together, under the lease that
    /// every creation of a set takes. What providers call the set follows one by one, and a caller
    /// who asks again finishes that.
    async fn once(&self, turn: &mut Turn) -> Result<Accepted, Stop> {
        let db = self.commands.db;
        let (mode, mut open) = match self.asked {
            Asked::Bind(_) => ("bind", Open::begin(db).await?),
            Asked::Create(_) => ("create", turn.lease(db).await?),
        };
        let settled = match self.settle(&mut open, &mut turn.folded).await {
            Ok(settled) => {
                let ended = open.0.commit().await;
                ended.map_err(|error| not_stored(error.into()))?;
                settled
            }
            Err(stop) => {
                // A connection that cannot roll back is closed, which does.
                let _ = open.0.rollback().await;
                return Err(stop);
            }
        };
        drop(open);
        self.commands.commits.record(NAME, &settled.stored);
        let Settled {
            proposal,
            scope,
            record,
            ..
        } = settled;
        let mappings = repointing::repoint(self.commands, &proposal, &scope).await?;
        Ok(Accepted {
            mode,
            proposal,
            scope,
            record,
            mappings,
        })
    }

    async fn settle(&self, open: &mut Open, folded: &mut Folded) -> Result<Settled, Stop> {
        open.no_limit().await?;
        let mut proposal = find(open, self.id)
            .await?
            .ok_or_else(|| MISSING.with(json!({ "proposalId": self.id })))?;
        let rejected = || REJECTED.with(json!({ "proposalId": self.id }));
        let is_new = match proposal.text("reviewStatus") {
            "rejected" => return Err(rejected()),
            status => status != "accepted",
        };
        let (scope, stored) = match self.asked {
            Asked::Bind(scope) => {
                if is_new {
                    let found = open.rows(SCOPE, &[scope]).await?;
                    if let Some(reason) = unsuited(&proposal, found.first()) {
                        return Err(TARGET.with(json!({
                            "proposalId": self.id,
                            "scopeRecordId": scope,
                            "reason": reason,
                        })));
                    }
                }
                (scope.clone(), Vec::new())
            }
            Asked::Create(given) => {
                let id = record_id(self.id);
                let stored = if is_new {
                    self.create(open, folded, &proposal, given, &id).await?
                } else {
                    Vec::new()
                };
                (id, stored)
            }
        };
        if is_new {
            let extra = self
                .tcgdex_creation
                .map(|set| json!({ "tcgdexCreation": set }))
                .unwrap_or_else(|| json!({}));
            let marked = open
                .rows(MARK, &[self.id, &scope, &extra.to_string()])
                .await?;
            proposal = match marked.into_iter().next() {
                Some(row) => Proposal::read(row)?,
                // Someone else decided about it first.
                None => find(open, self.id).await?.ok_or_else(rejected)?,
            };
            if proposal.text("reviewStatus") == "rejected" {
                return Err(rejected());
            }
        }
        if proposal.accepted_onto() != Some(&scope) {
            return Err(ELSEWHERE.with(json!({
                "proposalId": self.id,
                "acceptedScopeRecordId": proposal.told["acceptedScopeRecordId"],
            })));
        }
        let events = ReferenceRecord::EVENTS;
        let did = |kind: &str| stored.iter().any(|event| event.kind == kind);
        let record = match self.asked {
            Asked::Bind(_) => Value::Null,
            Asked::Create(_) => json!({
                "referenceRecordId": scope,
                "created": did(events.created),
                "published": did(events.published),
            }),
        };
        Ok(Settled {
            proposal,
            scope,
            record,
            stored,
        })
    }

    /// Creates and publishes the record a proposal becomes, or publishes the one that an earlier
    /// try left.
    async fn create(
        &self,
        open: &mut Open,
        folded: &mut Folded,
        proposal: &Proposal,
        given: &Given,
        id: &str,
    ) -> Result<Vec<Stored>, Stop> {
        let kind = proposal.kind;
        if kind != proposal.domain.leaf() && kind != Kind::Series {
            let details = json!({ "proposalId": self.id, "scopeKind": kind.as_str() });
            return Err(KIND.with(details));
        }
        let released = proposal.fill("releaseDate", given.released.as_deref())?;
        let code = proposal.fill("officialSetCode", given.code.as_deref())?;
        let (released, code) = (released.as_deref(), code.as_deref());

        let unlike = || HISTORY.with(json!({ "referenceRecordId": id }));
        let History { now, version } = History::on(open, id).await?.ok_or_else(unlike)?;
        // Read before the read models, so that a record they start to show meanwhile is seen twice
        // and never missed.
        let mut new = Vec::new();
        if now.is_none() {
            new = unprojected(open, folded).await?;
            let of = (proposal.domain.as_str(), kind.as_str());
            let known = open.rows(KNOWN, &[of.0, of.1, id]).await?;
            let known = known.iter().map(Known::deserialize);
            let mut known = known.collect::<Result<Vec<_>, _>>().map_err(|_| unread())?;
            let shown: HashSet<_> = known
                .iter()
                .map(|one| one.scope_record_id.clone())
                .collect();
            known.extend(
                new.iter()
                    .filter(|one| is_like(one, of, id, &shown))
                    .cloned(),
            );
            let candidates = candidates(proposal, code, &known);
            if !candidates.is_empty() {
                let details = json!({ "proposalId": self.id, "candidates": candidates });
                return Err(CANDIDATES.with(details));
            }
        }
        let parent = parent(open, proposal, given.parent.as_deref()).await?;
        let plan = Plan::of(proposal, id, parent, released, code)?;
        let events: Vec<Event> = match now {
            None => {
                let key = available(open, proposal, &plan, &new).await?;
                vec![created(proposal, &plan, key)?, published()]
            }
            Some(record) if !plan.is(&record, kind) => return Err(unlike()),
            Some(record) if record.status == Status::Draft => vec![published()],
            Some(_) => return Ok(Vec::new()),
        };
        let stream = format!("{RECORDS}{id}");
        let stored = self
            .commands
            .append_on(&mut open.0, &stream, version, events);
        stored.await
    }
}

/// Whether a record that the read models do not show yet could be of a proposal of a game and kind.
fn is_like(new: &Known, of: (&str, &str), id: &str, shown: &HashSet<String>) -> bool {
    (new.product_domain.as_str(), new.scope_kind.as_str()) == of
        && ["draft", "active"].contains(&new.lifecycle_status.as_str())
        && new.scope_record_id != id
        && !shown.contains(&new.scope_record_id)
}

fn created(proposal: &Proposal, plan: &Plan, key: &str) -> Result<Event, Stop> {
    let parent = json!({ "relationshipType": "part-of", "referenceId": plan.parent });
    let body = json!({
        "typeKey": proposal.kind.as_str(),
        "key": key,
        "name": proposal.text("name"),
        "attributes": plan.attributes,
        "relationships": [parent],
    });
    Ok(record_created(&plan.id, &body)?)
}

fn published() -> Event {
    (ReferenceRecord::EVENTS.published, json!({}))
}

/// The one command. None for a path that is another's.
pub async fn command(
    commands: &Commands<'_>,
    path: &str,
    id: &str,
    body: Body,
) -> Result<Option<Answer>, Stop> {
    if path != ACCEPT {
        return Ok(None);
    }
    let sent = sent::any(body).await?.unwrap_or_default();
    let asked = Asked::read(&sent).ok_or_else(|| Stop::Told(unclear()))?;
    let asked = &asked;
    let accept = Accept {
        commands,
        id,
        asked,
        tcgdex_creation: None,
    };
    let accepted = accept.carry_out(&mut Turn::default()).await?;
    Ok(Some(accepted.into()))
}

#[cfg(test)]
pub mod tests {
    use super::*;

    /// The code of every reason, and what a caller is told of it.
    pub fn reasons() -> [(&'static str, &'static str); 17] {
        [
            MISSING,
            REJECTED,
            ELSEWHERE,
            CANDIDATES,
            NO_LINE,
            KEY,
            HISTORY,
            BUSY,
            TARGET,
            KIND,
            FIELD,
            PARENT,
            ATTRIBUTE,
            NEVER_PRINTED,
            PROVIDER_STOPPED,
            PROVIDER_UNAVAILABLE,
            NOT_LISTED,
        ]
        .map(|Reason(_, code, told)| (code, told))
    }

    pub fn a_proposal(more: Value) -> Proposal {
        let mut told = json!({
            "proposalId": "a", "scopeRecordId": "proposed-scope-a", "productDomain": "magic",
            "scopeKind": "set", "name": "Time Spiral", "officialSetCode": "TSP",
            "releaseDate": "2006-10-06", "languageEditions": ["en"], "reviewStatus": "proposed",
            "acceptedScopeRecordId": null, "evidence": {},
        });
        for (name, value) in more.as_object().unwrap() {
            told[name] = value.clone();
        }
        Proposal::read(told).unwrap()
    }

    fn known(more: Value) -> Known {
        let mut row = json!({
            "scopeRecordId": "ref_1", "referenceRecordId": "ref_1", "key": "ice-age",
            "name": "Ice Age", "officialSetCode": "ICE", "languageEditions": ["en"],
            "lifecycleStatus": "active", "productDomain": "magic", "scopeKind": "set",
        });
        for (name, value) in more.as_object().unwrap() {
            row[name] = value.clone();
        }
        Known::deserialize(&row).unwrap()
    }

    fn code(stop: Stop) -> Value {
        match stop {
            Stop::Told(answer) => answer.body["error"].clone(),
            Stop::Failed(_) => panic!("it failed"),
        }
    }

    #[test]
    fn a_caller_asks_for_one_of_two_and_for_nothing_else() {
        let bind = |scope: &str| Some(Asked::Bind(scope.into()));
        let create = |parent: Option<&str>, released: Option<&str>, code: Option<&str>| {
            Some(Asked::Create(Given {
                parent: parent.map(str::to_owned),
                released: released.map(str::to_owned),
                code: code.map(str::to_owned),
            }))
        };
        for (sent, asked) in [
            (
                json!({ "bind": { "scopeRecordId": " ref_1 " } }),
                bind("ref_1"),
            ),
            (json!({ "bind": { "scopeRecordId": " " } }), None),
            (json!({ "bind": { "scopeRecordId": null } }), None),
            (json!({ "bind": {} }), None),
            (
                json!({ "bind": { "scopeRecordId": "ref_1", "a": 1 } }),
                None,
            ),
            (json!({ "bind": ["ref_1"] }), None),
            (
                json!({ "bind": { "scopeRecordId": "a" }, "create": {} }),
                None,
            ),
            (json!({ "scopeRecordId": "a" }), None),
            (json!({}), None),
            (json!([]), None),
            (json!(null), None),
            (json!({ "create": {} }), create(None, None, None)),
            (json!({ "create": null }), None),
            (
                json!({ "create": {
                    "parentScopeRecordId": " ref_1", "releaseDate": "2024-02-29 ", "officialSetCode": "A"
                } }),
                create(Some("ref_1"), Some("2024-02-29"), Some("A")),
            ),
            (
                json!({ "create": { "releaseDate": null, "officialSetCode": null } }),
                create(None, None, None),
            ),
            (json!({ "create": { "releaseDate": "2023-02-29" } }), None),
            (json!({ "create": { "releaseDate": "2024-2-29" } }), None),
            (json!({ "create": { "releaseDate": 2024 } }), None),
            (json!({ "create": { "officialSetCode": "" } }), None),
            (json!({ "create": { "name": "A" } }), None),
        ] {
            assert_eq!(Asked::read(&sent), asked, "{sent}");
        }
    }

    #[test]
    fn a_new_record_has_an_id_of_its_proposal_and_a_key_of_its_code() {
        // The first letters of the SHA-256 of "a".
        assert_eq!(record_id("a"), "ref_ca978112ca1bbdcafac231b39a");
        for (code, name, languages, key) in [
            (Some("SV8a"), "Terastal", &["ja"][..], "sv8a-ja"),
            (Some("OP-01"), "Romance Dawn", &["en", "ja"], "op-01-en-ja"),
            (Some("\u{306f}"), "Pok\u{e9}mon GO!", &[], "pokemon-go"),
            (
                None,
                " Time  Spiral ",
                &["en", "\u{306f}"],
                "time-spiral-en",
            ),
            (None, "\u{306f}", &["ja"], ""),
        ] {
            assert_eq!(record_key(code, name, languages), key);
        }
    }

    #[test]
    fn what_a_caller_adds_was_missing_or_is_the_same() {
        let proposal = a_proposal(json!({ "officialSetCode": null }));
        let fill = |name, given| proposal.fill(name, given).map_err(code);
        assert_eq!(fill("officialSetCode", Some("A")), Ok(Some("A".into())));
        assert_eq!(fill("officialSetCode", None), Ok(None));
        let released = Some("2006-10-06".to_owned());
        assert_eq!(
            fill("releaseDate", Some("2006-10-06")),
            Ok(released.clone())
        );
        assert_eq!(fill("releaseDate", None), Ok(released));
        let refused = fill("releaseDate", Some("2006-10-07")).unwrap_err();
        assert_eq!(refused["code"], FIELD.1);
        let details = json!({ "proposalId": "a", "field": "releaseDate" });
        assert_eq!(refused["details"], details);
    }

    #[test]
    fn a_record_with_the_same_code_or_name_is_a_candidate_unless_its_language_differs() {
        let told = |proposal: Value, one: Value| {
            let proposal = a_proposal(proposal);
            let code = proposal.told["officialSetCode"].as_str();
            let found = candidates(&proposal, code, &[known(one)]);
            found.first().map(|one| one["matchedBy"].clone())
        };
        let (by_id, by_name) = (Some(json!("identity")), Some(json!("normalized-name")));
        for (proposal, one, matched_by) in [
            (json!({}), json!({}), None),
            (
                json!({}),
                json!({ "officialSetCode": "t-s p" }),
                by_id.clone(),
            ),
            (json!({}), json!({ "key": "TSP" }), by_id.clone()),
            (
                json!({}),
                json!({ "name": "time spiral!" }),
                by_name.clone(),
            ),
            (
                json!({}),
                json!({ "name": "Time Spiral", "languageEditions": [" EN", 1] }),
                by_name.clone(),
            ),
            (
                json!({}),
                json!({ "name": "Time Spiral", "languageEditions": [] }),
                by_name.clone(),
            ),
            (
                json!({}),
                json!({ "officialSetCode": "TSP", "languageEditions": ["ja"] }),
                None,
            ),
            (
                json!({ "languageEditions": ["ja"] }),
                json!({ "name": "Time Spiral", "languageEditions": ["ja"] }),
                None,
            ),
            (
                json!({ "officialSetCode": null, "name": "\u{306f}" }),
                json!({ "name": "\u{307e}", "officialSetCode": null }),
                None,
            ),
            (
                json!({ "evidence": { "a": { "externalId": "ice age" }, "b": 1 } }),
                json!({}),
                by_id.clone(),
            ),
        ] {
            let say = format!("{proposal} {one}");
            assert_eq!(told(proposal, one), matched_by, "{say}");
        }
    }

    #[test]
    fn a_proposal_is_bound_to_a_live_record_of_its_game_kind_and_language() {
        let scope = |more: Value| {
            let mut scope = json!({
                "productDomain": "pokemon", "scopeKind": "expansion", "lifecycleStatus": "draft",
                "languageEditions": ["en"],
            });
            for (name, value) in more.as_object().unwrap() {
                scope[name] = value.clone();
            }
            scope
        };
        let pokemon = |languages: Value| {
            a_proposal(json!({
                "productDomain": "pokemon", "scopeKind": "expansion", "languageEditions": languages,
            }))
        };
        assert_eq!(unsuited(&pokemon(json!([])), None), Some("missing"));
        for (languages, more, told) in [
            (json!([]), json!({}), None),
            (json!([]), json!({ "languageEditions": [] }), None),
            (json!(["en"]), json!({ "languageEditions": [] }), None),
            (
                json!(["ja"]),
                json!({ "languageEditions": [] }),
                Some("language-editions"),
            ),
            (
                json!([]),
                json!({ "languageEditions": ["ja"] }),
                Some("language-editions"),
            ),
            (
                json!(["ja"]),
                json!({ "languageEditions": ["en", "JA "] }),
                None,
            ),
            (
                json!([]),
                json!({ "scopeKind": "series" }),
                Some("scope-kind"),
            ),
            (
                json!([]),
                json!({ "productDomain": "magic" }),
                Some("product-domain"),
            ),
            (
                json!([]),
                json!({ "lifecycleStatus": "archived", "productDomain": "magic" }),
                Some("lifecycle"),
            ),
        ] {
            let say = format!("{languages} {more}");
            assert_eq!(
                unsuited(&pokemon(languages), Some(&scope(more))),
                told,
                "{say}"
            );
        }
        let magic = json!({ "productDomain": "magic", "scopeKind": "set", "languageEditions": [] });
        let proposal = a_proposal(json!({ "languageEditions": ["fr"] }));
        assert_eq!(unsuited(&proposal, Some(&scope(magic))), None);
    }

    fn a_plan(proposal: &Proposal) -> Result<Plan, Stop> {
        let text = |name: &str| proposal.told[name].as_str();
        let parent = "ref_line".to_owned();
        Plan::of(
            proposal,
            "ref_1",
            parent,
            text("releaseDate"),
            text("officialSetCode"),
        )
    }

    #[test]
    fn a_set_needs_a_date_a_code_and_a_language_and_a_series_does_not() {
        for (missing, name) in [
            (
                json!({ "releaseDate": null, "officialSetCode": null }),
                REQUIRED[0],
            ),
            (json!({ "officialSetCode": null }), REQUIRED[1]),
            (json!({ "languageEditions": [] }), REQUIRED[2]),
        ] {
            let told = code(a_plan(&a_proposal(missing)).err().unwrap());
            assert_eq!(told["code"], ATTRIBUTE.1);
            let details = json!({ "proposalId": "a", "attributeKey": name });
            assert_eq!(told["details"], details);
        }
        let series = json!({ "scopeKind": "series", "officialSetCode": null, "releaseDate": null });
        let plan = a_plan(&a_proposal(series)).ok().unwrap();
        assert_eq!(plan.keys, ["magic-time-spiral-en", "time-spiral-en"]);
        assert_eq!(plan.attributes, json!({ "language-editions": ["en"] }));
    }

    /// What becomes of a record, event by event. None once one cannot follow.
    fn after(events: &[(&str, Value)]) -> Option<Option<Written<ReferenceRecord>>> {
        events.iter().try_fold(None, |now, (kind, payload)| {
            follow(now, "ref_1", kind, payload).map(Some)
        })
    }

    #[test]
    fn a_record_that_an_earlier_try_left_is_the_one_that_was_planned() {
        let proposal = a_proposal(json!({}));
        let plan = a_plan(&proposal).ok().unwrap();
        let is = |key: &str, more: &[(&'static str, Value)], change: Value| {
            let (kind, mut payload) = created(&proposal, &plan, key).ok().unwrap();
            for (name, value) in change.as_object().unwrap() {
                payload[name] = value.clone();
            }
            let events: Vec<_> = [(kind, payload)].into_iter().chain(more.to_vec()).collect();
            plan.is(&after(&events).unwrap().unwrap(), Kind::Set)
        };
        let deprecated = (ReferenceRecord::EVENTS.deprecated, json!({}));
        assert!(is("tsp-en", &[], json!({})));
        assert!(is("magic-tsp-en", &[published()], json!({})));
        assert!(!is("tsp-en", &[published(), deprecated], json!({})));
        assert!(!is("tsp", &[], json!({})));
        assert!(!is("tsp-en", &[], json!({ "typeKey": "expansion" })));
        let part = |to: &str| json!({ "relationshipType": "part-of", "referenceId": to });
        for relationships in [
            json!([]),
            json!([part("ref_2")]),
            json!([part("ref_line"), part("ref_2")]),
        ] {
            assert!(!is(
                "tsp-en",
                &[],
                json!({ "relationships": relationships })
            ));
        }
    }

    #[test]
    fn events_that_no_command_writes_in_that_order_are_no_history() {
        let events = ReferenceRecord::EVENTS;
        let created = (
            events.created,
            json!({ "referenceRecordId": "ref_1", "key": "a" }),
        );
        let resolved = "catalog.reference-record.aliases-resolved";
        let revised = (events.revised, json!({ "key": "b" }));
        let bare = |kind: &'static str| (kind, json!({}));
        let [published, deprecated, archived] =
            [events.published, events.deprecated, events.archived].map(bare);
        let all = [
            created.clone(),
            (resolved, json!({ "referenceRecordId": "ref_1" })),
            published.clone(),
            revised.clone(),
            deprecated.clone(),
            archived.clone(),
        ];
        for count in 0..=all.len() {
            assert!(after(&all[..count]).is_some(), "{count}");
        }
        for wrong in [
            vec![published.clone()],
            vec![(events.created, json!({ "referenceRecordId": "ref_2" }))],
            vec![created.clone(), created.clone()],
            vec![
                created.clone(),
                (resolved, json!({ "referenceRecordId": "ref_2" })),
            ],
            vec![created.clone(), deprecated],
            vec![created.clone(), archived],
            vec![created.clone(), published.clone(), published],
            vec![
                created.clone(),
                ("catalog.reference-record.renamed", json!({})),
            ],
            all.iter().cloned().chain([revised]).collect(),
        ] {
            assert!(after(&wrong).is_none(), "{wrong:?}");
        }
    }

    #[test]
    fn a_record_that_the_read_models_do_not_show_is_made_of_its_events() {
        let written = |attributes: Value, key: &str| {
            let payload = json!({
                "referenceRecordId": "ref_1", "key": key, "attributes": attributes,
                "name": { "defaultLocale": "ja", "values": { "en": "A", "ja": "B" } },
            });
            let record = after(&[(ReferenceRecord::EVENTS.created, payload)])
                .unwrap()
                .unwrap();
            let row = json!({ "productDomain": "magic", "scopeKind": "set" });
            Known::written("ref_1", &row, &record)
        };
        let attributes = json!({
            "official-set-code": " ", "set-code": " B ", "language-editions": ["ja", " en ", "ja", 1],
        });
        let one = written(attributes, "a").unwrap();
        assert_eq!(
            (one.name.as_str(), one.official_set_code.as_deref()),
            ("B", Some("B"))
        );
        assert_eq!(one.language_editions, json!(["en", "ja"]));
        assert_eq!(one.lifecycle_status, "draft");
        assert!(written(json!({}), "").is_none());

        let of = ("magic", "set");
        let shown = HashSet::from(["ref_9".to_owned()]);
        assert!(is_like(&one, of, "ref_2", &shown));
        assert!(!is_like(&one, ("magic", "series"), "ref_2", &shown));
        assert!(!is_like(&one, of, "ref_1", &shown));
        assert!(!is_like(
            &one,
            of,
            "ref_2",
            &HashSet::from(["ref_1".to_owned()])
        ));
        let over = known(json!({ "lifecycleStatus": "deprecated" }));
        assert!(!is_like(&over, of, "ref_2", &shown));
    }
}
