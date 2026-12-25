//! Whether the Catalog has the Product a caller names.

use crate::product::{Product, by_dimension};
use chase_sets_catalog_product_selection::{Resolution, resolve};
use chase_sets_event_store::{DbError, Pool};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Verdict {
    /// An active Catalog Item has this very Product.
    Exact,
    /// The Options name another Product, or none.
    Other,
    Missing,
    Retired,
    /// The Catalog Item is not published, or its rules cannot be read.
    Unavailable,
}

/// None when the Catalog did not answer, which is logged here.
pub async fn judge(catalog: &Pool, product: &Product) -> Option<Verdict> {
    match ask(catalog, product).await {
        Ok(verdict) => Some(verdict),
        Err(error) => {
            tracing::warn!(
                r#type = "collections.saved_list.catalog_unanswered",
                reason = %error,
                "The Catalog did not answer for a Saved List."
            );
            None
        }
    }
}

async fn ask(catalog: &Pool, product: &Product) -> Result<Verdict, DbError> {
    let mut db = catalog.session().await?;
    let verdict = match resolve(&mut db, &product.item, &product.options).await? {
        Resolution::Product(mut found) => {
            by_dimension(&mut found.options);
            if found.id == product.id && found.options == product.options {
                Verdict::Exact
            } else {
                Verdict::Other
            }
        }
        Resolution::Refused => Verdict::Other,
        Resolution::Missing => Verdict::Missing,
        Resolution::Retired => Verdict::Retired,
        Resolution::Unavailable => Verdict::Unavailable,
    };
    Ok(verdict)
}
