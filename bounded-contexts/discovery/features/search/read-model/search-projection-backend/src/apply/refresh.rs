use super::{Applied, Error, Pass, Transaction, sql};
use crate::{
    document::{Document, ItemRow, Mirrors, ReferenceRow, content_text},
    envelope::array,
    references::reference_id,
};
use indexmap::IndexSet;
use serde_json::{Value, json};

named_row! {
    pub struct Container {
        pub container_catalog_item_id: String,
    }
}

pub(super) fn document_binds(d: &Document<'_>) -> Vec<Value> {
    let i = d.item;
    vec![
        json!(i.catalog_item_id),
        json!(i.slug),
        json!(i.language_code),
        json!(d.title_i18n),
        json!(i.title),
        json!(d.subtitle_i18n),
        json!(i.subtitle),
        json!(d.display_badges),
        json!(d.description_i18n),
        json!(i.description),
        json!(i.blueprint_id),
        json!(d.blueprint_name),
        json!(i.status),
        json!(d.category_names),
        json!(d.category_slugs),
        json!(d.tags),
        json!(d.field_values_text),
        json!(d.field_filter_values),
        json!(d.reference_filter_values),
        json!(d.dimension_filter_values),
        json!(d.image_urls),
        json!(d.product_asset_sets),
        json!(d.image_fallback),
        json!(d.set_code),
        json!(d.card_number),
        json!(d.english[0]),
        json!(d.english[1]),
        json!(d.english[2]),
        json!(d.english[3]),
        json!(d.simple[0]),
        json!(d.simple[1]),
        json!(d.simple[2]),
        json!(d.simple[3]),
        json!(d.embedded_text_hash),
        json!(i.updated_at),
    ]
}

impl<T: Transaction> Pass<'_, T> {
    fn references(&mut self, item: &ItemRow) -> Applied<T, Vec<ReferenceRow>> {
        let mut frontier: IndexSet<String> = item
            .field_values
            .iter()
            .filter_map(|f| reference_id(&f.value).map(str::to_owned))
            .collect();
        let mut records = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for _ in 0..=4 {
            if frontier.is_empty() {
                break;
            }
            let rows: Vec<ReferenceRow> =
                self.rows(sql::REFERENCES, json!(frontier.iter().collect::<Vec<_>>()))?;
            seen.extend(rows.iter().map(|r| r.reference_record_id.clone()));
            frontier = rows
                .iter()
                .flat_map(|r| array(&r.relationships))
                .filter_map(|edge| edge["referenceId"].as_str())
                .filter(|id| !seen.contains(*id))
                .map(str::to_owned)
                .collect();
            records.extend(rows);
        }
        Ok(records)
    }

    fn upsert(&mut self, i: &ItemRow, target: &Target) -> Applied<T> {
        let id = &i.catalog_item_id;
        let field_ids: IndexSet<_> = i.field_values.iter().map(|f| &f.field_id).collect();
        let fields = if field_ids.is_empty() {
            vec![]
        } else {
            self.rows(sql::FIELDS, json!(field_ids.iter().collect::<Vec<_>>()))?
        };
        let references = self.references(i)?;
        let bp = i.blueprint_id.as_deref().filter(|s| !s.is_empty());
        let dimensions = match bp {
            Some(id) => self.rows(sql::OPTIONS, json!(id))?,
            None => vec![],
        };
        let ids: IndexSet<_> = i.category_ids.iter().map(String::as_str).collect();
        let unique = json!(ids.iter().collect::<Vec<_>>());
        if i.category_ids.len() != ids.len() {
            self.query(
                sql::REPAIR,
                &[json!(id), json!(unique.to_string()), json!(i.updated_at)],
            )?;
        }
        let blueprints = match bp {
            Some(id) => self.rows(sql::BLUEPRINT_NAMES, json!([id]))?,
            None => vec![],
        };
        let categories = if ids.is_empty() {
            vec![]
        } else {
            self.rows(sql::CATEGORIES, unique)?
        };
        let contents = self.rows(sql::CONTENTS, json!(id))?;
        let mirrors = Mirrors {
            blueprints,
            categories,
            fields,
            references,
            dimensions,
        };
        let d = mirrors
            .document(Some(i), &contents, self.aliases)
            .map_err(Error::Document)?
            .ok_or(Error::InvalidRow)?;
        // Before the row is written, so a market refresh still in flight either
        // commits first or finds this committed row.
        if target.market.is_some() {
            self.query(sql::MARKET_LOCK, &[json!(id)])?;
        }
        if self.query(target.upsert, &document_binds(&d))?.count > 0 {
            self.query(target.terms, &[json!(id), json!(d.identity_terms)])?;
            // As the incumbent does after a live upsert; the rebuild computes
            // every shadow row's signals itself.
            if let Some(market) = target.market {
                self.query(market, &[json!(id)])?;
            }
        }
        Ok(())
    }

    pub(super) fn refresh(&mut self, id: &str, propagate: bool) -> Applied<T> {
        self.refresh_into(id, &LIVE, propagate)
    }

    pub(super) fn rebuild_item(&mut self, id: &str) -> Applied<T> {
        self.refresh_into(id, &SHADOW, true)
    }

    /// The containing products alone, for an item whose own row another refresh writes.
    pub(super) fn refold(&mut self, id: &str) -> Applied<T> {
        let item = self.item(id)?;
        self.containers(id, item, &LIVE)
    }

    fn refresh_into(&mut self, id: &str, target: &Target, refold: bool) -> Applied<T> {
        let item = self.item(id)?;
        match &item {
            None => {
                self.query(target.missing, &[json!(id)])?;
                self.query(target.missing_terms, &[json!(id)])?;
            }
            Some(i) if i.status == "archived" => {
                let binds = [json!(id), json!(i.updated_at)];
                self.query(target.archived, &binds)?;
                self.query(target.archived_terms, &binds)?;
            }
            Some(i) => self.upsert(i, target)?,
        }
        if refold {
            self.containers(id, item, target)?;
        }
        Ok(())
    }

    fn containers(&mut self, id: &str, item: Option<ItemRow>, target: &Target) -> Applied<T> {
        let t = content_text(item.as_ref()).map_err(Error::Content)?;
        let at = match item {
            Some(i) => i.updated_at,
            None => self.tx.now().map_err(Error::Port)?,
        };
        let lines = self.query(
            sql::UPDATE_LINES,
            &[
                json!(id),
                json!(t.content_search_text),
                json!(t.content_search_text_simple),
                json!(at),
            ],
        )?;
        // The full walk folds every container itself, in mirror order.
        if !target.cascade {
            return Ok(());
        }
        let mut containers = IndexSet::new();
        for v in lines.rows {
            let row: Container = serde_json::from_value(v).map_err(|_| Error::InvalidRow)?;
            containers.insert(row.container_catalog_item_id);
        }
        // Direct, one hop, in RETURNING order. This is not a bounded site.
        for container in containers {
            self.refresh(&container, false)?;
        }
        Ok(())
    }
}

struct Target {
    upsert: &'static str,
    terms: &'static str,
    missing: &'static str,
    missing_terms: &'static str,
    archived: &'static str,
    archived_terms: &'static str,
    market: Option<&'static str>,
    cascade: bool,
}

const LIVE: Target = Target {
    upsert: sql::UPSERT,
    terms: sql::TERMS,
    missing: sql::MISSING,
    missing_terms: sql::MISSING_TERMS,
    archived: sql::ARCHIVED,
    archived_terms: sql::ARCHIVED_TERMS,
    market: Some(sql::MARKET),
    cascade: true,
};

const SHADOW: Target = Target {
    upsert: sql::SHADOW_UPSERT,
    terms: sql::SHADOW_TERMS,
    missing: sql::SHADOW_MISSING,
    missing_terms: sql::SHADOW_MISSING_TERMS,
    archived: sql::SHADOW_ARCHIVED,
    archived_terms: sql::SHADOW_ARCHIVED_TERMS,
    market: None,
    cascade: false,
};
