//! The drafts of slabs that came into inventory without the seller's list, one card at a time
//! (`read-model/slab-drafts.ts`). The last list names an eBay listing's grading company and
//! certificate, and only one listing here may have the same two: a draft, of the same grade. A
//! card that was added from a list before finds a new draft the same way once its first is
//! withdrawn.
use super::store::stock_draft;
use chase_sets_channels_ebay_listing_check_runner::condition;
use chase_sets_projection_runner::{
    js,
    postgres::{Error, Handler},
};
use serde::Deserialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use tokio_postgres::{
    Row,
    types::{FromSql, ToSql},
};

pub(crate) const LIST: &str =
    "SELECT list FROM channels_ebay_stock_runs WHERE connection_id=$1 AND account_id=$2";

pub(crate) const ROWS: &str = concat!(
    "SELECT listing_id,listing,status,",
    stock_draft!(),
    " AS draft_id
     FROM channels_ebay_listing_stock stock WHERE connection_id=$1 AND account_id=$2
     ORDER BY asked_at DESC,position,listing_id"
);

pub(crate) const HERE: &str = r#"SELECT listing_id AS "draftId",listing_status AS status,graded_card->>'gradingCompany' AS company,
       graded_card->>'grade' AS grade,graded_card->>'certificationNumber' AS certificate
     FROM channels_listing_publication_facts WHERE account_id=$1 AND (listing_id=ANY($3::text[])
       OR regexp_replace(regexp_replace(upper(normalize(graded_card->>'certificationNumber',NFKC)),'\s','','g'),'^#','')
         =ANY($2::text[]))"#;

const WITHDRAWN: &str = "withdrawn";

/// What the match needs of a listing in the seller's list (`StockChoice`).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Choice {
    pub listing_id: String,
    #[serde(default)]
    pub title: Value,
    pub company: String,
    pub certificate: String,
    #[serde(default)]
    pub grades: Vec<Grade>,
}

#[derive(Debug, Clone, Deserialize)]
pub(crate) struct Grade {
    pub label: String,
}

/// A listing here of a slab with one of those certificates, or the draft of a card that was added.
#[derive(Debug, Clone)]
pub(crate) struct Here {
    pub draft_id: String,
    pub status: String,
    pub company: Option<String>,
    pub grade: Option<String>,
    pub certificate: Option<String>,
}

/// A card whose draft was found by its slab (`SlabDraft`).
#[derive(Debug, Clone, PartialEq)]
pub struct SlabDraft {
    pub listing_id: String,
    pub title: Value,
    pub company: String,
    pub certificate: String,
    pub draft_id: String,
    /// The list added this card before, and the draft it was given then is gone.
    pub again: bool,
}

impl SlabDraft {
    pub(crate) fn slab(&self) -> Identity {
        identity(&self.company, &self.certificate)
    }
}

/// What tells one slab from another.
pub type Identity = (String, Option<String>);

/// Company and certificate, however each is written (`slabIdentity`).
pub fn identity(company: &str, certificate: &str) -> Identity {
    (
        js::trim(company).to_uppercase(),
        condition::certificate(Some(certificate)),
    )
}

/// Whether a draft's graded card is that slab (`isCard`). One without a number is none.
pub(crate) fn is_of(graded: &Value, slab: &Identity) -> bool {
    let text = |name: &str| graded[name].as_str();
    let number = text("certificationNumber").filter(|number| !number.is_empty());
    let Some((company, number)) = text("gradingCompany").zip(number) else {
        return false;
    };
    identity(company, number) == *slab
}

/// The draft of each eBay listing whose slab names exactly one. `open` is what the last list
/// offers. `added` are the listings that were added from a list before, each with the draft it
/// has: one whose draft was withdrawn is free for a new one of the same slab, and the grade need
/// not be eBay's then.
pub(crate) fn matched(
    open: Vec<Choice>,
    added: Vec<(Value, String)>,
    here: &[Here],
) -> Result<Vec<SlabDraft>, Error> {
    let gone: HashSet<_> = here
        .iter()
        .filter(|listing| listing.status == WITHDRAWN)
        .map(|listing| listing.draft_id.as_str())
        .collect();
    let (again, held): (Vec<_>, Vec<_>) = added
        .into_iter()
        .partition(|(_, draft)| gone.contains(draft.as_str()));
    // A draft belongs to one card. One on eBay now comes before one that was added earlier.
    let mut given: HashSet<_> = held.into_iter().map(|(_, draft)| draft).collect();
    let mut by_slab: HashMap<_, Vec<&Here>> = HashMap::new();
    for listing in here {
        let text = |of: &Option<String>| of.clone().filter(|text| !text.is_empty());
        if let Some((company, number)) = text(&listing.company).zip(text(&listing.certificate)) {
            let slab = identity(&company, &number);
            by_slab.entry(slab).or_default().push(listing);
        }
    }
    let again = again.into_iter().map(|(listing, _)| {
        let listing = serde_json::from_value(listing).map_err(|_| Error::State)?;
        Ok::<(Choice, bool), Error>((listing, true))
    });
    let slabs = open.into_iter().map(|listing| Ok((listing, false)));
    let mut found = Vec::new();
    for slab in slabs.chain(again) {
        let (listing, again) = slab?;
        let same = by_slab.get(&identity(&listing.company, &listing.certificate));
        let (removed, others): (Vec<&Here>, Vec<&Here>) = same
            .into_iter()
            .flatten()
            .partition(|it| it.status == WITHDRAWN);
        let [only] = others.as_slice() else {
            continue;
        };
        if only.status != "draft" || given.contains(&only.draft_id) {
            continue;
        }
        // A withdrawn listing here had eBay's grade where the seller entered a card wrong.
        let named: HashSet<_> = [only]
            .into_iter()
            .chain(&removed)
            .filter_map(|it| Some(js::trim(it.grade.as_deref()?).to_uppercase()))
            .collect();
        let is_named = |grade: &Grade| named.contains(&grade.label.to_uppercase());
        if !again && !listing.grades.iter().any(is_named) {
            continue;
        }
        given.insert(only.draft_id.clone());
        found.push(SlabDraft {
            listing_id: listing.listing_id,
            title: listing.title,
            company: listing.company,
            certificate: listing.certificate,
            draft_id: only.draft_id.clone(),
            again,
        });
    }
    Ok(found)
}

fn get<'a, T: FromSql<'a>>(row: &'a Row, name: &str) -> Result<T, Error> {
    row.try_get(name).map_err(|_| Error::State)
}

/// The drafts found by their slab for a seller (`matchedCards`), in the order they are shown. How
/// old the list is does not count for photos that were asked for.
pub async fn read(
    handler: &Handler<'_>,
    (account, connection): (&str, &str),
) -> Result<Vec<SlabDraft>, Error> {
    let seller: [&(dyn ToSql + Sync); 2] = [&connection, &account];
    let run = handler.rows(LIST, &seller).await?;
    let list = match run.first() {
        Some(row) => get::<Option<Value>>(row, "list")?,
        None => None,
    };
    let choices = list.and_then(|mut list| list.get_mut("choices").map(Value::take));
    let mut open: Vec<Choice> = match choices {
        None | Some(Value::Null) => Vec::new(),
        Some(choices) => serde_json::from_value(choices).map_err(|_| Error::State)?,
    };
    let (mut taken, mut added) = (HashSet::new(), Vec::new());
    for row in &handler.rows(ROWS, &seller).await? {
        let status: &str = get(row, "status")?;
        if status != "refused" {
            taken.insert(get::<String>(row, "listing_id")?);
        }
        let draft = get::<Option<String>>(row, "draft_id")?;
        if let Some(draft) = draft.filter(|draft| status == "added" && !draft.is_empty()) {
            added.push((get::<Value>(row, "listing")?, draft));
        }
    }
    open.retain(|choice| !taken.contains(&choice.listing_id));
    if open.is_empty() && added.is_empty() {
        return Ok(Vec::new());
    }
    let certificates = open.iter().map(|it| Some(it.certificate.as_str()));
    let certificates: Vec<Option<&str>> = certificates
        .chain(added.iter().map(|(it, _)| it["certificate"].as_str()))
        .collect();
    let drafts: Vec<_> = added.iter().map(|(_, draft)| draft.as_str()).collect();
    let rows = handler
        .rows(HERE, &[&account, &certificates, &drafts])
        .await?;
    let here = rows.iter().map(|row| {
        Ok(Here {
            draft_id: get(row, "draftId")?,
            status: get(row, "status")?,
            company: get(row, "company")?,
            grade: get(row, "grade")?,
            certificate: get(row, "certificate")?,
        })
    });
    let here = here.collect::<Result<Vec<_>, Error>>()?;
    matched(open, added, &here)
}
