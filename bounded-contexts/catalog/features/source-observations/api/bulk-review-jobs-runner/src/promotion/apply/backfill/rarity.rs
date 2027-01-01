//! The rarity of a promoted Japanese card that had none: the one its own record states since, or that of
//! the English print of the same artwork. `fillMissingRarity` and `english-print-rarity-source.ts`.
use super::{
    super::{Applied, sized},
    *,
};
use crate::promotion::artwork;

const RARITY: &str = "rarity";

/// Whose word a rarity is.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Word {
    Own,
    English,
}

fn is_filled(provider: Option<&str>, external: Option<&str>) -> bool {
    provider.is_some_and(|provider| same(provider, "tcgdex"))
        && external.is_some_and(|external| !artwork::sets_of(external).is_empty())
}

impl<'a> Past<'a> {
    fn of(unit: Unit<'a>, candidate: &'a Candidate) -> Option<Self> {
        Some(Self {
            unit,
            snapshot: candidate.snapshot.as_ref()?,
            plan: candidate.plan.as_ref()?,
            choices: &candidate.resolved,
        })
    }

    /// `missingRarityField`: the field of a Japanese TCGdex card's rarity that neither the plan nor a
    /// reviewer settled.
    fn lacks_rarity(&self) -> Option<String> {
        let path = Value::from(snapshot::path_of(RARITY));
        let is_approved = match &self.snapshot["proposedCatalogItemFacts"][RARITY] {
            Value::Null => false,
            Value::String(rarity) => !js::trim(rarity).is_empty(),
            _ => true,
        };
        let language = text(&self.snapshot["identity"], "languageCode");
        let is_left = !is_approved
            && language.is_some_and(|language| same(language, "ja"))
            && self.is_told_by_tcgdex()
            && !self.is_reviewed(&path);
        if !is_left {
            return None;
        }
        // There are none in the plan of a linked Item.
        let mut fields = self.fields().iter();
        let field = fields.find(|field| field["fieldPath"] == path)?;
        text(field, "fieldId").map(str::to_owned)
    }

    /// `acceptsRarity`: one that nobody set or cleared, or that this candidate added before.
    fn takes(&self, item: &Item, history: &[Entry], field: &str, word: Word) -> bool {
        if lacks_field(item, history, field) {
            return true;
        }
        let mut last = history.iter().rev();
        let last = last.find(|entry| sets(entry, field));
        let last = last.and_then(|entry| entry.corrects.as_ref());
        item.is_open()
            && item.field(field).is_some()
            && last.is_some_and(|last| {
                last.candidate == self.unit.candidate
                    && (word == Word::Own || last.english.is_some())
            })
    }
}

/// Whether the rarity of its Item may be missing.
pub fn may_lack(unit: Unit<'_>, candidate: &Candidate) -> bool {
    Past::of(unit, candidate).is_some_and(|past| past.lacks_rarity().is_some())
}

/// The promotion itself is complete: an Item this may not write now keeps its missing rarity.
pub async fn finish<S: Store>(
    store: &mut S,
    unit: Unit<'_>,
    applied: Applied,
) -> Result<Applied, Failed<S>> {
    let done = filled(store, unit, &applied.candidate).await;
    let is_changed = spared(done, || false)?;
    Ok(applied.after(is_changed))
}

/// `writeMissingRarity`
async fn filled<S: Store>(
    store: &mut S,
    unit: Unit<'_>,
    candidate: &Candidate,
) -> Result<bool, Failed<S>> {
    let Some(past) = Past::of(unit, candidate) else {
        return Ok(false);
    };
    let Some(field) = past.lacks_rarity() else {
        return Ok(false);
    };
    let (snapshot, plan) = (past.snapshot, past.plan);
    let id = text(plan, "catalogItemId").unwrap_or_default();
    let history = store.stream(&format!("{}{id}", item::STREAM)).await?;
    let item = Item::read(&history)?;
    if !past.takes(&item, &history, &field, Word::Own) {
        return Ok(false);
    }

    let members = members(store, snapshot, |_| false).await?;
    // A record that states the card's rarity since can also state another finish of the same card.
    let refinished = match past.finish() {
        Some(field) => {
            let is_corrected = past.wrote_last(&history, &field);
            finish::refinished(store, unit, snapshot, &members, is_corrected).await?
        }
        None => Vec::new(),
    };
    let described = described(&members, &refinished);
    let describing: Vec<_> = described.iter().map(|of| &of.current).collect();
    let authors = current_authors(store, unit, &describing).await?;
    let mut stated = authors.iter();
    let is_stated = stated.any(|of| past.stated(RARITY, of.revision.facts()).is_some());
    let own = past.corrected(&[(RARITY, field.clone())], &authors).pop();
    // Records that disagree state a rarity too, so nothing is taken from elsewhere.
    let mut lacking = authors.iter().map(|of| &of.revision).filter(|_| !is_stated);
    let lacking = lacking.find(|of| is_filled(Some(&of.provider), Some(&of.external)));
    let english = match lacking {
        Some(card) => english(store, card).await?,
        None => None,
    };
    let (change, word) = match (own, &english) {
        (Some(own), _) => (own, Word::Own),
        (None, Some(print)) => {
            let value = print.rarity.clone().into();
            (Change { field, value }, Word::English)
        }
        (None, None) => return Ok(false),
    };
    let holds = |item: &Item| {
        let held = item.field(&change.field);
        held.is_some_and(|held| alike(held, &change.value))
    };
    if holds(&item) {
        return Ok(false);
    }

    let blueprint = text(&plan["catalogMapping"], "blueprintId");
    let wanted = target::Wanted {
        candidate: unit.candidate,
        snapshot,
        bound: Some(id),
        reuse: &[],
        blueprint: blueprint.unwrap_or_default(),
    };
    let session = acquired(store, wanted, &author::pinned(&authors)).await?;
    let target = held(&session)?;
    let baseline = session.evidence.item_history(id);
    let language = text(&snapshot["identity"], "languageCode").unwrap_or_default();
    if target.blueprint() != blueprint
        || !target::same_language(target, language)
        || !past.takes(target, baseline, &change.field, word)
        || holds(target)
    {
        return Ok(false);
    }
    verified(baseline, plan, Expected::Followed)?;
    let write = Write {
        stream: session.item_stream(),
        expected: baseline.len(),
        events: target.decide(&change.command())?.into_iter().collect(),
    };
    sized(&write)?;
    let fence = Write {
        events: Vec::new(),
        ..write.clone()
    };
    let fence = session.fenced(vec![fence])?;
    must::<S>(stored(store, &fence).await?)?;
    let why = Correction {
        candidate: unit.candidate.to_owned(),
        english: english.map(|print| [print.observation, print.external, print.hash]),
    };
    must::<S>(store.correct(&write, &why).await?)?;
    Ok(true)
}

/// `findEnglishPrintRarity`. None too while this very revision of the card is not stored yet: the
/// next promotion asks again.
async fn english<S: Store>(
    store: &mut S,
    card: &source::Revision,
) -> Result<Option<artwork::Card>, Failed<S>> {
    let sets = artwork::sets_of(&card.external);
    let Some(own) = store.tcgdex_card(&card.id, &card.hash).await? else {
        return Ok(None);
    };
    Ok(artwork::matching(&own, store.tcgdex_cards(sets).await?))
}

#[cfg(test)]
mod tests;
