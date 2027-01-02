//! The finish of a promoted Pokemon card that TCGdex knows better by now. It fills in an ordinary
//! one for a card it knows no version of. `refinishedMembers` and `finishReferenceEvents`.
use super::*;
use crate::candidate as candidates;
use std::collections::HashSet;

/// Where a plan names the field.
pub const PATH: &str = "catalogItem.cardVariant";

/// What an Item's finish becomes.
#[derive(Debug, Clone)]
pub struct Finish {
    pub change: Change,
    /// What TCGdex has called this variant.
    names: HashSet<String>,
    /// What TCGdex named for this card in another variant, and does not any more.
    stale: HashSet<Pair>,
}

fn is_tcgdex_card(of: &source::Revision) -> bool {
    same(&of.provider, "tcgdex") && of.kind() == "pokemon-card"
}

/// The records whose card has another finish than the approved one and that still describe this
/// Item: the card has no print in the approved finish any more, and no other candidate holds the
/// new one. An Item whose finish was corrected before can also go back to the approved one, and a
/// card in the approved finish can have another name for it by now, when all these records agree on it.
pub async fn refinished<'a, S: Store>(
    store: &mut S,
    unit: Unit<'_>,
    snapshot: &Value,
    members: &'a [Member],
    is_corrected: bool,
) -> Result<Vec<&'a str>, Failed<S>> {
    let mut refinished = Vec::new();
    let label = |of: &Value| facts::fact(of, "cardVariantLabel");
    let names: HashSet<_> = { members.iter() }
        .filter(|of| is_tcgdex_card(&of.current))
        .filter(|of| facts::same_product(of.approved.facts(), of.current.facts()))
        .filter_map(|of| label(of.current.facts()))
        .collect();
    for Member {
        approved, current, ..
    } in members
    {
        if approved.kind() != "pokemon-card" || !is_tcgdex_card(current) {
            continue;
        }
        let (approved, now) = (approved.facts(), current.facts());
        let is_renamed = names.len() == 1 && !names.contains(&label(approved).unwrap_or_default());
        let is_back = (is_corrected || is_renamed) && facts::same_product(approved, now);
        let is_printed = text(approved, "cardVariantSourceKey")
            .is_some_and(|source| now["variants"][source] == true);
        if !is_back && (is_printed || !facts::changes_finish(approved, now)) {
            continue;
        }
        // A finish nobody knows is no other candidate's, and the card's other facts still count.
        if is_back
            || now["cardVariantKey"] == facts::UNKNOWN_FINISH
            || is_free(store, unit, snapshot, now).await?
        {
            refinished.push(current.id.as_str());
        }
    }
    Ok(refinished)
}

/// Whether no other candidate holds this card in the finish it has now. One that was superseded
/// gave its records away.
async fn is_free<S: Store>(
    store: &mut S,
    unit: Unit<'_>,
    snapshot: &Value,
    now: &Value,
) -> Result<bool, Failed<S>> {
    let mut identity = snapshot["identity"].clone();
    identity["variantKey"] = now["cardVariantKey"].clone();
    let holder = facts::id_for(&facts::fingerprint(&identity, None));
    if holder == unit.candidate {
        return Ok(true);
    }
    let history = store
        .stream(&format!("{}{holder}", candidates::STREAM))
        .await?;
    let last = history.last();
    Ok(last.is_none_or(|last| last.kind == "catalog.merge-candidate.superseded"))
}

impl Finish {
    /// `correctedFinish`: what all of these records call it, if that is known.
    pub fn of(
        field: String,
        refinished: &[&str],
        authors: &[Author],
        members: &[Member],
    ) -> Option<Self> {
        let is_known = |author: &&Author| {
            refinished.contains(&author.revision.id.as_str())
                && author.kind() == "pokemon-card"
                && author.revision.facts()["cardVariantKey"] != facts::UNKNOWN_FINISH
        };
        let told: IndexSet<String> = { authors.iter() }
            .filter(is_known)
            .filter_map(Author::variant)
            .collect();
        let label = told.first().filter(|_| told.len() == 1)?;
        let keys = |of: &source::Revision| {
            let told = list(of.facts(), "externalCatalogItemReferences").iter();
            let told = told.filter_map(Pair::of).map(|pair| pair.canonical());
            told.collect::<Vec<_>>()
        };
        let cards = members
            .iter()
            .filter(|of| same(&of.current.provider, "tcgdex"));
        let variant =
            |of: &'_ source::Revision| text(of.facts(), "cardVariantKey").map(str::to_owned);
        let is_named = |of: &source::Revision| {
            let own = facts::fact(of.facts(), "cardVariantLabel");
            of.kind() == "pokemon-card" && own.as_ref() == Some(label)
        };
        let own: HashSet<_> = { cards.clone().map(|of| &of.current) }
            .filter(|of| is_named(of))
            .map(variant)
            .collect();
        let is_other =
            |of: &&source::Revision| of.kind() != "pokemon-card" || !own.contains(&variant(of));
        let (mut names, mut stale, mut kept) = (HashSet::new(), HashSet::new(), HashSet::new());
        for card in cards {
            kept.extend(keys(&card.current));
            let (other, own): (Vec<_>, Vec<_>) = card.recorded.iter().partition(is_other);
            let name = |of: &&source::Revision| facts::fact(of.facts(), "cardVariantLabel");
            names.extend(own.iter().filter_map(name));
            kept.extend(own.into_iter().flat_map(keys));
            stale.extend(other.into_iter().flat_map(keys));
        }
        stale.retain(|pair| !kept.contains(pair));
        Some(Self {
            change: Change {
                field,
                value: label.as_str().into(),
            },
            names,
            stale,
        })
    }

    /// `finishReferenceEvents`: a marketplace product is sold in one finish, so the Item gives up
    /// those of another. The next import links those of the finish it has now, for only an import
    /// can tell a product that several cards share. It keeps those of the finish it has, also ones
    /// its record no longer names: someone can have linked them. An Item whose finish only gets
    /// another name keeps all.
    pub fn unlinked(&self, item: &Item) -> Result<Vec<Written>, Refusal> {
        let mut events = Vec::new();
        let held = item.field(&self.change.field).and_then(Value::as_str);
        if held.is_some_and(|held| self.names.contains(held)) {
            return Ok(events);
        }
        for reference in list(&item.told, "externalCatalogItemReferences") {
            let is_stale = |pair: Pair| self.stale.contains(&pair.canonical());
            if Pair::of(reference).is_some_and(is_stale) {
                events.extend(item.decide(&json!({
                    "type": "UnlinkExternalCatalogItemReference",
                    "providerKey": reference["providerKey"],
                    "externalKey": reference["externalKey"],
                }))?);
            }
        }
        Ok(events)
    }
}

#[cfg(test)]
mod tests;
