//! Which of our sets somebody holds, by the file they export from TCGplayer: `held-set-resolution.ts`.
//! Nothing is stored.

mod file;

use crate::{Stop, order::compare};
use chase_sets_api_mounts::{Answer, Call, Failed};
use chase_sets_event_store::{
    Param, Pool, Type, column,
    room::{changes_only_databases, makes},
};
pub use file::LARGEST;
use file::{File, Held, Kept, Unread, folded};
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap};

pub const RESOLVE: &str = "/api/catalog/scope-sync-batches/resolve-held-sets";

const OBSERVED: &str = "SELECT unit_key, scope_kind, language_code, external_id, label FROM catalog_provider_scope_observations WHERE provider_key = 'tcgplayer' AND unit_key = ANY($1::text[]) AND language_code = 'en' AND scope_kind IN ('set', 'expansion') ORDER BY unit_key ASC, language_code ASC, label ASC, external_id ASC";
const MAPPED: &str = "SELECT m.unit_key, COALESCE(m.set_name, m.set_id) AS set_coordinate, m.scope_record_id, m.review_status, r.product_domain, r.scope_kind FROM catalog_provider_scope_mappings m LEFT JOIN catalog_scope_records r ON r.scope_record_id = m.scope_record_id WHERE m.provider_key = 'tcgplayer' AND m.unit_key = ANY($1::text[]) AND COALESCE(m.set_name, m.set_id) = ANY($2::text[]) ORDER BY m.unit_key ASC, set_coordinate ASC, m.scope_record_id ASC, m.mapping_id ASC";

/// One of `tcgplayerSingleCardUnitConstraints`: a unit, its game and what a file may call that.
type Game = (&'static str, &'static str, &'static [&'static str]);

const GAMES: [Game; 5] = [
    (
        "tcgplayer:mtg:single-card:source-observation-import",
        "magic",
        &[
            "magic",
            "magic: the gathering",
            "magic the gathering",
            "mtg",
        ],
    ),
    (
        "tcgplayer:pokemon:single-card:source-observation-import",
        "pokemon",
        &["pokemon", "pokemon trading card game", "pokemon tcg"],
    ),
    (
        "tcgplayer:yugioh:single-card:source-observation-import",
        "yugioh",
        &["yu-gi-oh!", "yugioh", "yu-gi-oh", "yu gi oh"],
    ),
    (
        "tcgplayer:one-piece:single-card:source-observation-import",
        "one-piece",
        &["one piece card game", "one piece", "onepiece", "opcg"],
    ),
    (
        "tcgplayer:lorcana:single-card:source-observation-import",
        "lorcana",
        &["disney lorcana", "lorcana"],
    ),
];

fn game(line: &str) -> Option<&'static Game> {
    GAMES.iter().find(|(_, _, names)| names.contains(&line))
}

/// Something by its unit and its name there.
fn key(unit: &str, name: &str) -> String {
    format!("{unit}\0{name}")
}

/// A set of the file, with its names as they are compared.
struct Named {
    held: Held,
    line: String,
    set: String,
}

impl Named {
    fn told(&self, rest: Value) -> Value {
        let mut told = json!({
            "productLine": self.held.line,
            "setName": self.held.set,
            "rowCount": self.held.rows,
        });
        if let (Value::Object(told), Value::Object(rest)) = (&mut told, rest) {
            told.extend(rest);
        }
        told
    }
}

/// `parsed.pairs`: the order in which sets that compare the same are told.
fn sorted(file: File) -> Vec<Named> {
    let named = file.sets.into_iter().map(|held| {
        let (line, set) = (folded(&held.line), folded(&held.set));
        (key(&line, &set), Named { held, line, set })
    });
    let mut named: Vec<(String, Named)> = named.collect();
    named.sort_by(|(one, _), (other, _)| compare(one, other));
    named.into_iter().map(|(_, named)| named).collect()
}

/// Which record a name of a set was mapped to.
struct Mapping {
    record: String,
    status: String,
    domain: Option<String>,
    kind: Option<String>,
}

impl Mapping {
    fn is_accepted(&self) -> bool {
        ["accepted", "auto-accepted"].contains(&&*self.status)
            && self.domain.is_some()
            && self.kind.is_some()
    }
}

/// What was found of each set, which is told by its place.
#[derive(Default)]
struct Told {
    resolved: Vec<(usize, Value)>,
    unresolved: Vec<(usize, Value)>,
}

impl Told {
    fn leaves(&mut self, at: usize, named: &Named, reason: &str, domain: Option<&str>) {
        let why = json!({ "reason": reason, "productDomain": domain });
        self.unresolved.push((at, named.told(why)));
    }

    /// `HeldSetResolution`
    fn answer(mut self, sets: &[Named], rows: usize) -> Value {
        let mut totals = json!({ "rows": rows, "distinctPairs": sets.len() });
        for (list, pairs, rows) in [
            (&mut self.resolved, "resolvedPairs", "resolvedRows"),
            (&mut self.unresolved, "unresolvedPairs", "unresolvedRows"),
        ] {
            list.sort_by(|(one, _), (other, _)| {
                let (one, other) = (&sets[*one], &sets[*other]);
                compare(&one.line, &other.line).then_with(|| compare(&one.set, &other.set))
            });
            totals[pairs] = list.len().into();
            let of = list.iter().map(|(at, _)| sets[*at].held.rows);
            totals[rows] = of.sum::<usize>().into();
        }
        let values = |list: Vec<(usize, Value)>| -> Value {
            list.into_iter().map(|(_, told)| told).collect()
        };
        json!({
            "resolved": values(self.resolved),
            "unresolved": values(self.unresolved),
            "totals": totals,
        })
    }
}

/// `POST /scope-sync-batches/resolve-held-sets`
pub async fn resolve(db: &Pool, call: Call) -> Result<Answer, Stop> {
    let content_type = call.header("content-type").unwrap_or_default();
    let body = match call.body.read_up_to(LARGEST.here()).await {
        Ok(body) => body,
        Err(refused) => return Ok(refused),
    };
    changes_only_databases();
    // A large file takes a while, in which its thread answers nobody else.
    let most = Kept::here();
    let read = tokio::task::spawn_blocking(move || file::read(&content_type, &body, most)).await;
    let file = match read.map_err(|_| Failed("a file of sets could not be read".into()))? {
        Ok(file) => file,
        Err(Unread::Left) => return Ok(Answer::relayed()),
        Err(Unread::Refused(status, code, told)) => return Ok(Answer::error(status, code, told)),
    };
    // What each set is told with, and its names, which are held several times until then.
    makes(file.sets.len() * 1_024 + file.text * 4).await?;
    let rows = file.rows;
    let sets = sorted(file);
    let told = told(db, &sets).await?;
    Ok(Answer::ok(told.answer(&sets, rows)))
}

/// `resolveHeldSetExport`
async fn told(db: &Pool, sets: &[Named]) -> Result<Told, Failed> {
    let mut told = Told::default();
    let mut of_games = Vec::new();
    for (at, named) in sets.iter().enumerate() {
        match game(&named.line) {
            None => told.leaves(at, named, "product-line-unresolved", None),
            Some(game) => of_games.push((at, named, game, key(game.0, &named.set))),
        }
    }
    if of_games.is_empty() {
        return Ok(told);
    }

    let mut session = db.session().await?;
    let units: BTreeSet<&str> = of_games.iter().map(|(_, _, game, _)| game.0).collect();
    let units: Vec<&str> = units.into_iter().collect();
    let keys = of_games.iter().map(|(.., key)| key.clone());
    let mut observed: HashMap<String, Vec<String>> = keys.map(|key| (key, Vec::new())).collect();
    let binds: [Param<'_>; 1] = [(&units, Type::TEXT_ARRAY)];
    let read = session.query_into(OBSERVED, &binds, |rows| {
        for row in &rows {
            let (unit, label): (&str, &str) = (column(row, 0)?, column(row, 4)?);
            if let Some(ids) = observed.get_mut(&key(unit, &folded(label))) {
                ids.push(column(row, 3)?);
            }
        }
        Ok::<_, Failed>(())
    });
    read.await??;

    let mut located = Vec::new();
    for (at, named, game, key) in of_games {
        match observed.get(&key).map(Vec::as_slice) {
            None | Some([]) => told.leaves(at, named, "set-unresolved", Some(game.1)),
            Some([id]) => located.push((at, named, game, id.clone())),
            Some(_) => told.leaves(at, named, "set-ambiguous", Some(game.1)),
        }
    }
    if located.is_empty() {
        return Ok(told);
    }

    let units: BTreeSet<&str> = located.iter().map(|(_, _, game, _)| game.0).collect();
    let units: Vec<&str> = units.into_iter().collect();
    let ids: BTreeSet<&str> = located.iter().map(|(.., id)| id.as_str()).collect();
    let ids: Vec<&str> = ids.into_iter().collect();
    let binds: [Param<'_>; 2] = [(&units, Type::TEXT_ARRAY), (&ids, Type::TEXT_ARRAY)];
    let read = session.query_into(MAPPED, &binds, |rows| {
        let mut mapped: HashMap<String, Vec<Mapping>> = HashMap::new();
        for row in &rows {
            let of = key(column(row, 0)?, column(row, 1)?);
            mapped.entry(of).or_default().push(Mapping {
                record: column(row, 2)?,
                status: column(row, 3)?,
                domain: column(row, 4)?,
                kind: column(row, 5)?,
            });
        }
        Ok::<_, Failed>(mapped)
    });
    let mapped = read.await??;
    drop(session);

    for (at, named, game, id) in &located {
        let Some(mappings) = mapped.get(&key(game.0, id)) else {
            told.leaves(*at, named, "mapping-missing", Some(game.1));
            continue;
        };
        let mut accepted = mappings.iter().filter(|mapping| mapping.is_accepted());
        let (Some(mapping), None) = (accepted.next(), accepted.next()) else {
            told.leaves(*at, named, "mapping-not-accepted", Some(game.1));
            continue;
        };
        let set = json!({
            "scopeRecordId": mapping.record,
            "productDomain": mapping.domain,
            "scopeKind": mapping.kind,
        });
        told.resolved.push((*at, named.told(set)));
    }
    Ok(told)
}

#[cfg(test)]
mod tests;
