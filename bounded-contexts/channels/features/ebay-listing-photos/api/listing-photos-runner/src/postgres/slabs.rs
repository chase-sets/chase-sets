//! The drafts of slabs that came into inventory without the seller's list, one card at a time
//! (`read-model/slab-drafts.ts`). The last list names an eBay listing's grading company and
//! certificate, and only one listing here may have the same two: a draft, of the same grade.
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
    "SELECT listing_id,status,",
    stock_draft!(),
    " AS draft_id
     FROM channels_ebay_listing_stock stock WHERE connection_id=$1 AND account_id=$2"
);

pub(crate) const HERE: &str = r#"SELECT listing_id AS "draftId",listing_status='draft' AS draft,graded_card->>'gradingCompany' AS company,
       graded_card->>'grade' AS grade,graded_card->>'certificationNumber' AS certificate
     FROM channels_listing_publication_facts WHERE account_id=$1 AND listing_status<>'withdrawn'
       AND graded_card->>'gradingCompany' IS NOT NULL
       AND regexp_replace(regexp_replace(upper(normalize(graded_card->>'certificationNumber',NFKC)),'\s','','g'),'^#','')
         =ANY($2::text[])"#;

/// What the match needs of a listing in the seller's list (`StockChoice`).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Choice {
    pub listing_id: String,
    pub company: String,
    pub certificate: String,
    pub grades: Vec<Grade>,
}

#[derive(Debug, Clone, Deserialize)]
pub(crate) struct Grade {
    pub label: String,
}

/// A listing here of a slab with one of those certificates.
#[derive(Debug, Clone)]
pub(crate) struct Here {
    pub draft_id: String,
    pub draft: bool,
    pub company: String,
    pub grade: Option<String>,
    pub certificate: String,
}

/// Company and certificate, however each is written (`slabIdentity`).
fn identity(company: &str, certificate: &str) -> (String, Option<String>) {
    (
        js::trim(company).to_uppercase(),
        condition::certificate(Some(certificate)),
    )
}

/// The draft of each eBay listing whose slab names exactly one. `own` are the drafts the list
/// itself made.
pub(crate) fn matched(
    open: &[Choice],
    here: &[Here],
    own: &HashSet<String>,
) -> HashMap<String, String> {
    let mut by_slab: HashMap<_, Vec<&Here>> = HashMap::new();
    for listing in here {
        let slab = identity(&listing.company, &listing.certificate);
        by_slab.entry(slab).or_default().push(listing);
    }
    let draft = |choice: &Choice| {
        let slab = identity(&choice.company, &choice.certificate);
        let [only] = by_slab.get(&slab)?.as_slice() else {
            return None;
        };
        let grade = js::trim(only.grade.as_deref()?).to_uppercase();
        let same = choice
            .grades
            .iter()
            .any(|it| it.label.to_uppercase() == grade);
        let found = only.draft && same && !own.contains(&only.draft_id);
        found.then(|| (choice.listing_id.clone(), only.draft_id.clone()))
    };
    open.iter().filter_map(draft).collect()
}

fn get<'a, T: FromSql<'a>>(row: &'a Row, name: &str) -> Result<T, Error> {
    row.try_get(name).map_err(|_| Error::State)
}

/// The drafts found by their slab for a seller, by eBay listing (`matchedCards`). How old the
/// list is does not count for photos that were asked for.
pub(crate) async fn read(
    handler: &Handler<'_>,
    (account, connection): (&str, &str),
) -> Result<HashMap<String, String>, Error> {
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
    let (mut taken, mut own) = (HashSet::new(), HashSet::new());
    for row in &handler.rows(ROWS, &seller).await? {
        if get::<&str>(row, "status")? != "refused" {
            taken.insert(get::<String>(row, "listing_id")?);
        }
        own.extend(get::<Option<String>>(row, "draft_id")?);
    }
    open.retain(|choice| !taken.contains(&choice.listing_id));
    if open.is_empty() {
        return Ok(HashMap::new());
    }
    let certificates: Vec<_> = open.iter().map(|it| it.certificate.as_str()).collect();
    let rows = handler.rows(HERE, &[&account, &certificates]).await?;
    let here = rows.iter().map(|row| {
        Ok(Here {
            draft_id: get(row, "draftId")?,
            draft: get(row, "draft")?,
            company: get(row, "company")?,
            grade: get(row, "grade")?,
            certificate: get(row, "certificate")?,
        })
    });
    let here = here.collect::<Result<Vec<_>, Error>>()?;
    Ok(matched(&open, &here, &own))
}
