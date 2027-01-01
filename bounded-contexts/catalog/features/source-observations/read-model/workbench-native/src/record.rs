//! The daily page of one Scope Record (`api/admin/scope-detail-workbench-location.ts`): the record says
//! which game, series and set the page is about, and its address what is chosen within them.

use chase_sets_projection_runner::js;
use serde_json::Value;
use std::borrow::Cow;
use url::Url;

use crate::{
    context::{self, FILTER, Params},
    scope::Scope,
    support::{list, plain},
};

/// What a record decides, whatever its page's address says of it. The last two are other names of the
/// two before them.
const DECIDED: [&str; 8] = [
    "productLineId",
    "productLineName",
    "seriesId",
    "seriesName",
    "expansionId",
    "expansionName",
    "setId",
    "setName",
];

/// `catalogScopeRecordIdFromPath`: the record whose page an address is.
pub fn named(url: &Url) -> Option<String> {
    context::named_in(url.path(), "/catalog/scopes/")
}

/// `catalogScopeDetailDailyLocation`, at the page's own path.
pub fn address(url: &Url, record: &Value) -> Url {
    let mut params = Params::of(url.query());
    let import_scope = params.get("importScope").unwrap_or_default();
    let provider_key = params.get("providerKey");
    if !import_scope.is_empty() && !is_inside(import_scope, provider_key, record) {
        params.delete("importScope");
    }
    params.keep(|name| !DECIDED.contains(&name.strip_prefix(FILTER).unwrap_or(name)));
    for (name, value) in decided(record) {
        params.set_told(name, Some(&on_one_line(value)));
    }
    params.set("scopeRecordId", plain(record, "scopeRecordId"));
    if params.get("languageCode").is_none_or(str::is_empty) {
        let first = list(record, "languageEditions").first();
        let first = first.and_then(Value::as_str).map(on_one_line);
        params.set_told("languageCode", first.as_deref());
    }
    let mut address = url.clone();
    address.set_query(Some(&params.query()));
    address
}

/// `onOneLine`: without the blanks around it, and with one space for a line break and those beside it.
/// Other blanks stay, because a provider's rows are matched to a set by its exact name.
fn on_one_line(text: &str) -> Cow<'_, str> {
    const BREAKS: [char; 2] = ['\r', '\n'];
    let text = js::trim(text);
    if !text.contains(BREAKS) {
        return Cow::Borrowed(text);
    }
    let lines = text.split(BREAKS).map(js::trim);
    let lines: Vec<&str> = lines.filter(|line| !line.is_empty()).collect();
    Cow::Owned(lines.join(" "))
}

/// `setScopeHierarchy`
fn decided(record: &Value) -> Vec<(&'static str, &str)> {
    let own = |member| plain(record, member);
    let (id, name) = (own("scopeRecordId"), own("name"));
    let line = ("productLineId", own("productLineScopeRecordId"));
    let mut decided = vec![("productLineName", own("productDomain"))];
    decided.extend(match own("scopeKind") {
        "product-line" => vec![("productLineId", id), ("productLineName", name)],
        "series" => vec![line, ("seriesId", id), ("seriesName", name)],
        "expansion" | "set" => vec![
            line,
            ("seriesId", own("seriesScopeRecordId")),
            ("expansionId", id),
            ("expansionName", name),
        ],
        _ => Vec::new(),
    });
    decided
}

/// `importScopeInsideScopeRecord`: one that says something of a level the record does not name has to
/// name the record itself, and all it says of the levels above has to be so.
fn is_inside(import_scope: &str, provider_key: Option<&str>, record: &Value) -> bool {
    let own = match plain(record, "scopeKind") {
        "product-line" => 0,
        "series" => 1,
        "expansion" | "set" => 2,
        _ => return false,
    };
    let asked = Scope::of_import(Some(import_scope), provider_key);
    let decided = decided(record);
    let of_record = |name: &str| {
        let mut named = decided.iter().filter(|(of, _)| *of == name);
        let named = named.next().map(|(_, value)| on_one_line(value));
        named.unwrap_or_default()
    };
    let levels = [
        ("productLineId", asked.product_line_id),
        ("seriesId", asked.series_id),
        ("expansionId", asked.expansion_id),
    ]
    .map(|(name, asked)| (asked.unwrap_or_default(), of_record(name)));
    let is_overridden = levels
        .iter()
        .all(|(asked, record)| asked.is_empty() || !record.is_empty());
    is_overridden
        || levels[..=own]
            .iter()
            .enumerate()
            .all(|(level, (asked, record))| {
                if asked.is_empty() {
                    level != own
                } else {
                    asked == record
                }
            })
}
