//! Accepts a set that was proposed because the Catalog had no record of it: onto a record there is,
//! or onto one made of what the proposal says. `provider-scope-discovery/api/route.ts` and
//! `proposal-acceptance.ts`.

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
use chase_sets_event_store::{StoreError, Stored, read_stream};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::collections::HashSet;

pub const ACCEPT: &str =
    "/api/catalog/provider-scope-discovery/canonical-scope-record-proposals/{proposalId}/accept";

/// Why a proposal is not accepted.
struct Reason(StatusCode, &'static str, &'static str);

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
const BUSY: Reason = Reason(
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

impl Reason {
    fn with(&self, details: Value) -> Stop {
        let Self(status, code, message) = self;
        let error = json!({ "code": code, "message": message, "details": details });
        Stop::Told(Answer::new(*status, json!({ "error": error })))
    }
}

/// `CanonicalScopeRecordProposalAcceptRequest`
#[derive(Debug, PartialEq)]
enum Asked {
    Bind(String),
    Create(Given),
}

/// What a caller adds to a proposal.
#[derive(Debug, Default, PartialEq)]
struct Given {
    parent: Option<String>,
    released: Option<String>,
    code: Option<String>,
}

impl Asked {
    /// `parseScopeRecordProposalAcceptRequest`: one of the two and nothing it does not know.
    fn read(sent: &Value) -> Option<Self> {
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
    fn read(told: Value) -> Result<Self, Failed> {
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
    ($rows:literal) => {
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
                               'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "updatedAt"
                FROM "#,
            $rows,
            ") AS proposal"
        )
    };
}

const PROPOSAL: &str = proposal!("catalog_scope_record_proposals WHERE proposal_id = $1");

/// `markCanonicalScopeRecordProposalAccepted`: one that was decided about meanwhile stays as it is.
const MARK: &str = concat!(
    "WITH accepted AS (
         UPDATE catalog_scope_record_proposals
         SET review_status = 'accepted', accepted_scope_record_id = $2, updated_at = now()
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

/// `listUnprojectedAcceptedScopes`
const UNPROJECTED: &str = "SELECT jsonb_build_object(
         'id', accepted.id, 'productDomain', accepted.product_domain,
         'scopeKind', accepted.scope_kind)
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

/// `readUnprojectedScopes`
async fn unprojected(open: &mut Open) -> Result<Vec<Known>, Stop> {
    let mut known = Vec::new();
    for row in open.rows(UNPROJECTED, &[]).await? {
        let id = row["id"].as_str().ok_or_else(unread)?;
        let record = History::on(open, id).await?.and_then(|history| history.now);
        known.extend(record.and_then(|record| Known::written(id, &row, &record)));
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

struct Accept<'a> {
    commands: &'a Commands<'a>,
    id: &'a str,
    asked: &'a Asked,
}

impl Accept<'_> {
    /// `acceptOnce`. A new record and the acceptance are written together, under the lease that
    /// every creation of a set takes. What providers call the set follows one by one, and a caller
    /// who asks again finishes that.
    async fn once(&self) -> Result<Answer, Stop> {
        let db = self.commands.db;
        let (mode, mut open) = match self.asked {
            Asked::Bind(_) => ("bind", Open::begin(db).await?),
            Asked::Create(_) => {
                let leased = keys::lease(db).await?;
                ("create", leased.ok_or_else(|| BUSY.with(json!({})))?)
            }
        };
        let settled = match self.settle(&mut open).await {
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
        Ok(Answer::ok(json!({
            "mode": mode,
            "scopeRecordId": scope,
            "proposal": proposal.told,
            "referenceRecord": record,
            "mappings": mappings,
        })))
    }

    async fn settle(&self, open: &mut Open) -> Result<Settled, Stop> {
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
                    self.create(open, &proposal, given, &id).await?
                } else {
                    Vec::new()
                };
                (id, stored)
            }
        };
        if is_new {
            let marked = open.rows(MARK, &[self.id, &scope]).await?;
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
            new = unprojected(open).await?;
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
    };
    let answer = match accept.once().await {
        // Someone else wrote to one of the streams. What there is now decides.
        Err(Stop::Told(told)) if told.body["error"]["code"] == "conflict" => accept.once().await,
        answer => answer,
    };
    answer.map(Some)
}
