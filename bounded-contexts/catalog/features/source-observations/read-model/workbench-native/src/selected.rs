//! The scope a page tells as selected (`selectedSourceScope` of
//! `primary-workbench-source-scope-workset.ts`), where no list of a provider's options is at hand:
//! a set that was named by its id alone has the name another provider's scope of the game gives it.

use chase_sets_projection_runner::js;
use serde_json::Value;

use crate::{
    context::Context,
    scope::{Row, Scope, letters},
    support::{is, option_scopes, text, texts},
};

/// `selectedSourceScope`
pub(crate) fn scope(context: &Context, profiles: &[Value], rows: &[Row]) -> Scope {
    let own = context.scope.clone().unwrap_or_default();
    let explicit = Scope {
        provider_key: context.provider_key.clone().or(own.provider_key),
        status: own
            .status
            .or_else(|| context.filter("status").map(str::to_owned)),
        ..own
    };
    let scope = if explicit.is_concrete() {
        explicit
    } else {
        Scope::of_context(context)
    };
    named(scope, profiles, rows)
}

/// `enrichedSetNameSelectedScope`
fn named(scope: Scope, profiles: &[Value], rows: &[Row]) -> Scope {
    let Some(provider) = crate::truthy(&scope.provider_key) else {
        return scope;
    };
    let active = profiles
        .iter()
        .find(|profile| is(profile, "active") && text(profile, "providerKey") == Some(provider));
    let offers_sets = option_scopes(active)
        .iter()
        .any(|kind| matches!(*kind, "set-name" | "expansion"));
    let set = scope
        .expansion_id
        .as_ref()
        .or(scope.expansion_name.as_ref());
    let Some(set) = set.filter(|set| offers_sets && !set.is_empty()) else {
        return scope;
    };
    let game = active.and_then(game_of_profile);
    let wanted = letters(Some(set));
    let sibling = rows.iter().find(|row| {
        let is_game = game.as_deref().is_some_and(|game| {
            game_in_scope(&Scope::of_row(row))
                .is_some_and(|row| row.contains(game) || game.contains(&row))
        });
        let is_set = letters(Some(&row.expansion_id)) == wanted
            || scope.expansion_id.is_none() && letters(Some(&row.expansion_name)) == wanted;
        is_game
            && is_set
            && !row.expansion_name.is_empty()
            && letters(Some(&row.expansion_name)) != wanted
    });
    let Some(row) = sibling else {
        return scope;
    };
    let line = scope.product_line_name.clone().or_else(|| {
        let own = Some(&row.product_line_name).filter(|name| !name.is_empty());
        own.cloned().or_else(|| {
            let game = game.filter(|_| scope.expansion_name.is_none());
            game.and_then(|game| line_name(&game)).map(str::to_owned)
        })
    });
    Scope {
        product_line_name: line,
        expansion_name: Some(row.expansion_name.clone()),
        ..scope
    }
}

/// `normalizeProductDomain`
pub(crate) fn word(text: &str) -> Option<String> {
    let text = text.to_lowercase();
    let word: String = text
        .chars()
        .filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        .collect();
    (!word.is_empty()).then_some(word)
}

/// `productDomainFromProfile`
fn game_of_profile(profile: &Value) -> Option<String> {
    let of_unit = text(profile, "ingestionUnitKey").and_then(|unit| unit.split(':').nth(1));
    let of_scope = || {
        let first = texts(profile, "supportedScopes").first().copied();
        first.and_then(|scope| scope.split('/').next())
    };
    of_unit.or_else(of_scope).and_then(word)
}

/// `productDomainFromScope`
pub(crate) fn game_in_scope(scope: &Scope) -> Option<String> {
    let id = js::trim(scope.product_line_id.as_deref().unwrap_or_default());
    let by_id = match id {
        "1" => Some("mtg"),
        "2" => Some("yugioh"),
        "3" => Some("pokemon"),
        _ => None,
    };
    let name = scope.product_line_name.as_deref();
    let by_name = || name.and_then(word).map(game_in);
    let of_id = || {
        let id = word(id)?;
        (!id.bytes().all(|byte| byte.is_ascii_digit())).then(|| game_in(id))
    };
    by_id.map(str::to_owned).or_else(by_name).or_else(of_id)
}

/// `productDomainFromProductLineName`: a name of no known game counts as itself.
fn game_in(word: String) -> String {
    let known = [
        ("pokemon", "pokemon"),
        ("magic", "mtg"),
        ("mtg", "mtg"),
        ("yugioh", "yugioh"),
    ];
    let known = known.into_iter().find(|(name, _)| word.contains(name));
    known.map_or(word, |(_, game)| game.to_owned())
}

/// `productLineDisplayNameFromDomain`
pub(crate) fn line_name(game: &str) -> Option<&'static str> {
    Some(match game {
        "lorcana" => "Disney Lorcana",
        "mtg" => "Magic: The Gathering",
        "onepiece" => "One Piece Card Game",
        "pokemon" => "Pokemon",
        "yugioh" => "Yu-Gi-Oh!",
        _ => return None,
    })
}
