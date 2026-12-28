//! Catalog > Proposed sets (`/catalog/scopes/proposed`): the sets providers offer that the Catalog has
//! no Scope Record for, and creating the checked ones, through the Catalog API as the signed-in staff
//! member.
//!
//! | Route | Answers |
//! |---|---|
//! | `GET /catalog/scopes/proposed?search&product_domain&scope_kind&page` | the proposals nobody has decided on |
//! | `POST /catalog/scopes/proposed?...` | creates the checked ones: the page with what became of each |
//!
//! A page holds as many proposals as one creation may take. Sending the same proposals again
//! finishes a creation that stopped early and repeats nothing, so an answer that never came is safe
//! to send again. A created set's page offers the sync preview for the sets just created, which is
//! the next step ([`sync_batches`](super::sync_batches)).
use std::{
    collections::{BTreeMap, BTreeSet},
    time::Duration,
};

use corten::{
    http::{HeaderMap, StatusCode},
    prelude::*,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use super::{
    api::{CONTEXT, Catalog as _, Kind, List},
    list_query, manages, screen,
    views::{self, ListScreen},
};
use crate::{
    api::{ApiError, Caller, Method},
    app::{Refusal, Shared, read_failed, refusal, sign_in},
    auth::{CatalogAccess, Staff, Viewer},
    text::Pilot,
};

const CREATE: &str = "/api/catalog/provider-scope-discovery/canonical-scope-record-proposals/create";
/// The API starts no further set after 25 seconds; the one it is on may take a little longer.
const CREATE_TIMEOUT: Duration = Duration::from_secs(45);

#[corten::routes(state = crate::app::Shared, area = crate::catalog::url::Catalog, caller = crate::auth::Staff<crate::auth::CatalogAccess>)]
pub mod url {
    /// The list's filters (the filter form's fields) and page (from 1).
    #[derive(Clone, Debug, Default, corten::Fields, corten::Route)]
    #[route(query)]
    pub struct ProposedQuery {
        pub search: Option<String>,
        pub product_domain: Option<String>,
        pub scope_kind: Option<String>,
        pub page: Option<u32>,
    }

    #[derive(Clone, Debug, Default)]
    #[route(
        "/catalog/scopes/proposed",
        get = crate::catalog::scope_proposals::page,
        post = crate::catalog::scope_proposals::create
    )]
    pub struct Proposed {
        #[route(query)]
        pub query: ProposedQuery,
    }
}

impl url::Proposed {
    /// The same list at `page`.
    pub fn at(query: &url::ProposedQuery, page: u32) -> Self {
        url::Proposed { query: url::ProposedQuery { page: (page > 1).then_some(page), ..query.clone() } }
    }
}

/// A set a provider offers and nobody has decided on (the API's canonical Scope Record proposal).
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct Proposal {
    pub proposal_id: String,
    pub product_domain: String,
    pub scope_kind: String,
    pub name: String,
    #[serde(default)]
    pub official_set_code: Option<String>,
    #[serde(default)]
    pub release_date: Option<String>,
    #[serde(default)]
    pub language_editions: Vec<String>,
}

/// The form's fields. Every row sends its `row`, `code` and `date`, checked or not, so the three
/// lists pair by position; `ids` are the checked rows. A fact the proposal has is sent blank,
/// because the API takes one only for a fact the proposal lacks.
#[derive(Clone, Debug, Default, Fields)]
#[serde(default)]
pub struct CreateInput {
    pub ids: Vec<String>,
    pub row: Vec<String>,
    pub code: Vec<String>,
    pub date: Vec<String>,
}

/// A row as the form sent it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Entry {
    pub code: String,
    pub date: String,
    pub chosen: bool,
}

/// The rows as the form sent them, by proposal.
pub type Entries = BTreeMap<String, Entry>;

impl CreateInput {
    pub fn entries(&self) -> Entries {
        let typed = |values: &[String], at: usize| values.get(at).map_or("", |value| value.trim()).to_owned();
        let mut entries: Entries = self
            .row
            .iter()
            .enumerate()
            .map(|(at, id)| (id.clone(), Entry { code: typed(&self.code, at), date: typed(&self.date, at), chosen: false }))
            .collect();
        for id in &self.ids {
            entries.entry(id.clone()).or_default().chosen = true;
        }
        entries
    }

    /// The API's request: the checked proposals once each, in the order shown, with the facts
    /// typed for them. None when no row is checked.
    pub fn body(&self) -> Option<Value> {
        let entries = self.entries();
        let mut seen = BTreeSet::new();
        let proposals: Vec<Value> = self
            .ids
            .iter()
            .filter(|id| !id.is_empty() && seen.insert(id.as_str()))
            .map(|id| {
                let mut item = Map::from_iter([("proposalId".to_owned(), Value::from(id.as_str()))]);
                if let Some(entry) = entries.get(id) {
                    for (key, value) in [("officialSetCode", &entry.code), ("releaseDate", &entry.date)] {
                        if !value.is_empty() {
                            item.insert(key.to_owned(), Value::from(value.as_str()));
                        }
                    }
                }
                Value::Object(item)
            })
            .collect();
        (!proposals.is_empty()).then(|| json!({ "proposals": proposals }))
    }
}

/// What became of a proposal.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "kebab-case")]
pub enum Outcome {
    Created,
    AlreadyCreated,
    Refused,
    Failed,
    NotStarted,
}

/// A provider set the API left for an operator to accept, and why.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct Review {
    pub provider_key: String,
    pub unit_key: String,
    pub reason: String,
}

/// A Scope Record that may already be the proposed set.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    pub scope_record_id: String,
    pub name: String,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, ToJson)]
#[serde(default, rename_all = "camelCase")]
pub struct Details {
    pub attribute_key: Option<String>,
    pub candidates: Vec<Candidate>,
}

#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct Problem {
    #[serde(default)]
    pub message: String,
    #[serde(default)]
    pub details: Details,
}

/// A proposal's outcome: a created one names its Scope Record, a refused or failed one says why.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
#[serde(rename_all = "camelCase")]
pub struct Created {
    pub proposal_id: String,
    #[serde(default)]
    pub name: Option<String>,
    pub outcome: Outcome,
    #[serde(default)]
    pub scope_record_id: Option<String>,
    #[serde(default)]
    pub mappings_accepted: u64,
    #[serde(default)]
    pub mappings_needing_review: Vec<Review>,
    #[serde(default)]
    pub other_names: Vec<String>,
    #[serde(default)]
    pub error: Option<Problem>,
}

impl Created {
    /// Its Scope Record, when it has one now.
    pub fn scope(&self) -> Option<&str> {
        matches!(self.outcome, Outcome::Created | Outcome::AlreadyCreated).then_some(self.scope_record_id.as_deref()).flatten()
    }

    pub fn title(&self) -> &str {
        self.name.as_deref().unwrap_or(&self.proposal_id)
    }
}

/// What a creation came to, a proposal at a time, in the order sent.
#[derive(Clone, Debug, Deserialize, Serialize, ToJson)]
pub struct Creation {
    pub items: Vec<Created>,
}

/// The page: the list, and after a creation what became of it. `error` is a request that went
/// nowhere or got no answer; `list_failed`, that the list could not be read again after one.
#[derive(Serialize, ToJson)]
pub struct Screen {
    #[serde(flatten)]
    pub list: ListScreen<Proposal>,
    pub creation: Option<Creation>,
    pub error: Option<String>,
    pub list_failed: bool,
}

/// The list's page, or its last one when the page asked for is past it (creating the last page's
/// sets empties it).
async fn read_list(caller: &Caller<'_>, query: &url::ProposedQuery) -> Result<ListScreen<Proposal>, ApiError> {
    let page = query.page.unwrap_or(1).max(1);
    let list = read_page(caller, query, page).await?;
    if list.items.is_empty() && page > list.pages {
        return read_page(caller, query, list.pages).await;
    }
    Ok(list)
}

async fn read_page(caller: &Caller<'_>, query: &url::ProposedQuery, page: u32) -> Result<ListScreen<Proposal>, ApiError> {
    let filters = [("search", &query.search), ("productDomain", &query.product_domain), ("scopeKind", &query.scope_kind)];
    let rest = format!("/canonical-scope-record-proposals?reviewStatus=proposed&{}", list_query(&filters, page));
    let list = caller.read_at::<List<Proposal>>(Kind::ProviderScopeDiscovery, &rest).await?;
    Ok(screen(list, page))
}

pub(crate) async fn page(
    req: Req,
    corten::Caller(staff): corten::Caller<Staff<CatalogAccess>>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::Proposed>,
) -> HtmlResult {
    let caller = config.platform.caller(&headers, config.proto, None);
    let list = match read_list(&caller, &route.query).await {
        Ok(list) => list,
        Err(error) => return read_failed(&req, error, false),
    };
    let screen = Screen { list, creation: None, error: None, list_failed: false };
    draw(&req, &staff.viewer, &route.query, &screen, &Entries::new(), StatusCode::OK)
}

pub(crate) async fn create(
    req: Req,
    corten::Caller(staff): corten::Caller<Staff<CatalogAccess>>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::Proposed>,
    Form(input): Form<CreateInput>,
) -> HtmlResult {
    let p: Pilot = req.t();
    let caller = config.platform.caller(&headers, config.proto, None);
    let (creation, error, status) = match input.body() {
        None => (None, Some(p.proposed_none_chosen().to_owned()), StatusCode::UNPROCESSABLE_ENTITY),
        Some(body) => {
            let sent = caller.request(Method::POST, CREATE, CONTEXT).timeout(CREATE_TIMEOUT).json(&body);
            match caller.write::<Creation>(sent).await {
                Ok((creation, _)) => (Some(creation), None, StatusCode::OK),
                Err(error) => match refusal(&req, error) {
                    Refusal::SignIn => return sign_in(&req),
                    Refusal::Again(status, message) => (None, Some(message), status),
                    Refusal::Failed(error) => {
                        tracing::warn!("creating proposed sets got no usable answer: {error}");
                        (None, Some(p.proposed_unknown().to_owned()), StatusCode::BAD_GATEWAY)
                    }
                },
            }
        }
    };
    // What was created must stay on the page even when the list cannot be read again.
    let (list, list_failed) = match read_list(&caller, &route.query).await {
        Ok(list) => (list, false),
        Err(error) => {
            tracing::warn!("the proposed sets could not be read after a creation: {error}");
            (self::screen(List { items: Vec::new(), total: 0 }, 1), true)
        }
    };
    let screen = Screen { list, creation, error, list_failed };
    draw(&req, &staff.viewer, &route.query, &screen, &input.entries(), status)
}

fn draw(
    req: &Req,
    viewer: &Viewer,
    query: &url::ProposedQuery,
    screen: &Screen,
    entries: &Entries,
    status: StatusCode,
) -> HtmlResult {
    let p: Pilot = req.t();
    let view = views::proposed_sets(req.t(), p, query, screen, entries, manages(viewer));
    let html = html! {
        <crate::views::Layout req={req} viewer={Some(viewer)} title={p.proposed_title()} head="">
            {view}
        </crate::views::Layout>
    };
    if status == StatusCode::OK { req.screen(screen, html) } else { req.page_with_status(status, html) }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn texts(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| (*value).to_owned()).collect()
    }

    #[test]
    fn the_request_holds_the_checked_sets_once_with_the_facts_typed_in_their_own_rows() {
        let input = CreateInput {
            ids: texts(&["c", "a", "c"]),
            row: texts(&["a", "b", "c"]),
            code: texts(&["", "B1", " C1 "]),
            date: texts(&["", "2020-02-02", "2020-03-03"]),
        };
        assert_eq!(
            input.body(),
            Some(json!({ "proposals": [
                { "proposalId": "c", "officialSetCode": "C1", "releaseDate": "2020-03-03" },
                { "proposalId": "a" },
            ] }))
        );
        let entries = input.entries();
        assert_eq!(entries["b"], Entry { code: "B1".into(), date: "2020-02-02".into(), chosen: false }, "kept, not sent");
        assert!(entries["c"].chosen);
    }

    #[test]
    fn nothing_checked_is_no_request() {
        let input = CreateInput { row: texts(&["a"]), code: texts(&["A1"]), date: texts(&[""]), ..Default::default() };
        assert_eq!(input.body(), None);
        assert_eq!(CreateInput { ids: texts(&[""]), ..Default::default() }.body(), None);
    }

    #[test]
    fn only_a_created_set_has_a_scope_record() {
        let of = |outcome: &str| -> Created {
            serde_json::from_value(json!({ "proposalId": "p", "name": null, "outcome": outcome, "scopeRecordId": "scp_1" }))
                .unwrap()
        };
        assert_eq!(of("created").scope(), Some("scp_1"));
        assert_eq!(of("already-created").scope(), Some("scp_1"));
        for outcome in ["refused", "failed", "not-started"] {
            assert_eq!(of(outcome).scope(), None, "{outcome}");
        }
        assert_eq!(of("created").title(), "p", "a proposal without a name is shown by its id");
    }
}
