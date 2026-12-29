//! What is read of Catalog Items that someone wants to publish, whether a job asks or
//! an operator: their rows, and what their display identities resolve to now.
use super::get;
use crate::publication::{NAMED, Readiness, Row, Rules, Stored, named};
use chase_sets_catalog_admin_item_runner::postgres::resolve;
pub use chase_sets_catalog_admin_item_runner::postgres::{Bind, Rows};
use chase_sets_catalog_admin_item_runner::{Collation, history::Item, identity::Identity};
use chase_sets_projection_runner::postgres::{Error, append::now};
use serde_json::Value;
use tokio_postgres::types::Type;

/// `listCatalogItemsForBulkPublish` and `loadCatalogItemPublicationIdentityRows`,
/// with the version of each row a refresh is guarded by.
const FIND: &str = "SELECT item.language_code, item.title_i18n, item.title, item.subtitle_i18n,
       item.subtitle, item.status, item.blueprint_id, item.field_values, item.category_ids,
       item.xmin::text, blueprint.name, blueprint.status, blueprint.field_rules,
       ARRAY(
         SELECT source.provider_key FROM catalog_external_product_references AS source
         WHERE source.catalog_item_id = item.catalog_item_id
         UNION
         SELECT source.provider_key FROM catalog_external_catalog_item_references AS source
         WHERE source.catalog_item_id = item.catalog_item_id
         ORDER BY provider_key
       ),
       identity.xmin::text, identity.title, identity.subtitle, identity.display_template_key,
       identity.display_template_target_kind, identity.display_template_target_id,
       identity.display_identity_hash, identity.resolver_version, identity.resolution_status,
       identity.missing_tokens, item.catalog_item_id,
       (
         SELECT jsonb_object_agg(field.field_id, field.name)
         FROM jsonb_path_query(blueprint.field_rules, '$[*].fieldId') AS rule(field_id)
         JOIN catalog_fields AS field ON field.field_id = rule.field_id #>> '{}'
       ),
       to_char(identity.resolved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"')
     FROM catalog_items AS item
     LEFT JOIN catalog_blueprints AS blueprint ON blueprint.blueprint_id = item.blueprint_id
     LEFT JOIN catalog_item_display_identities AS identity
       ON identity.catalog_item_id = item.catalog_item_id
      AND identity.language_code = item.language_code
     WHERE item.catalog_item_id = ANY($1::text[])";
/// `getCatalogItemPublicationBlueprint`.
const RULES: &str = "SELECT blueprint.status, blueprint.field_rules,
       (
         SELECT jsonb_object_agg(field.field_id, field.name)
         FROM jsonb_path_query(blueprint.field_rules, '$[*].fieldId') AS rule(field_id)
         JOIN catalog_fields AS field ON field.field_id = rule.field_id #>> '{}'
       )
     FROM catalog_blueprints AS blueprint WHERE blueprint.blueprint_id = $1";
/// The guarded write of `resolveAndPersistCatalogItemDisplayIdentity`.
const REFRESH: &str = "UPDATE catalog_item_display_identities AS identity
     SET title = $5, subtitle = $6, display_template_key = $7, display_template_target_kind = $8,
       display_template_target_id = $9, display_identity_hash = $10, resolver_version = $11,
       resolution_status = $12, missing_tokens = $13, resolved_at = $14::text::timestamptz,
       updated_at = $14::text::timestamptz
     FROM catalog_items AS item
     WHERE identity.catalog_item_id = $1 AND identity.language_code = $2
       AND item.catalog_item_id = identity.catalog_item_id
       AND item.xmin::text = $3 AND identity.xmin::text = $4
     RETURNING
       to_char(identity.resolved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"')";

/// What is read of an item before its stream.
pub struct Found {
    pub id: String,
    pub row: Row,
    /// What its display identity is resolved from. None for a row that cannot be read.
    pub item: Option<Item>,
    /// What it resolves to now, once it was judged.
    pub resolved: Option<Identity>,
    pub readiness: Readiness,
    /// Which versions the item's row and its display identity's had.
    versions: (String, Option<String>),
    /// When its display identity was stored.
    resolved_at: Option<String>,
    pub collation: Collation,
}

impl Found {
    fn read(found: &tokio_postgres::Row, collation: Collation) -> Result<Self, Error> {
        let stored = match get::<Option<String>>(found, 15)? {
            None => None,
            Some(title) => Some(Stored {
                title,
                subtitle: get(found, 16)?,
                template: get(found, 17)?,
                target_kind: get(found, 18)?,
                target_id: get(found, 19)?,
                hash: get(found, 20)?,
                version: get(found, 21)?,
                status: get(found, 22)?,
                missing: get(found, 23)?,
            }),
        };
        let json =
            |column| Ok::<Value, Error>(get::<Option<_>>(found, column)?.unwrap_or_default());
        let row = Row {
            language: get(found, 0)?,
            title_i18n: json(1)?,
            title: get(found, 2)?,
            subtitle_i18n: json(3)?,
            subtitle: get(found, 4)?,
            status: get(found, 5)?,
            blueprint: get(found, 6)?,
            fields: json(7)?,
            categories: json(8)?,
            blueprint_name: get(found, 10)?,
            rules: Rules {
                status: get(found, 11)?,
                fields: json(12)?,
                names: json(25)?,
            },
            providers: get(found, 13)?,
            stored,
        };
        let id: String = get(found, 24)?;
        Ok(Self {
            item: row.item(&id),
            id,
            row,
            resolved: None,
            readiness: Readiness::Unavailable,
            versions: (get(found, 9)?, get(found, 14)?),
            resolved_at: get(found, 26)?,
            collation,
        })
    }

    /// Stores what the item resolves to now. Whether it could: not over rows that moved
    /// since they were read.
    pub async fn refresh(&mut self, source: &impl Rows) -> Result<bool, Error> {
        let identity = self.resolved.as_ref().ok_or(Error::State)?;
        let stored = Stored::of(identity);
        let now = now()?;
        let binds: [Bind<'_>; 14] = [
            (&self.id, Type::TEXT),
            (&identity.language, Type::TEXT),
            (&self.versions.0, Type::TEXT),
            (&self.versions.1, Type::TEXT),
            (&stored.title, Type::TEXT),
            (&stored.subtitle, Type::TEXT),
            (&stored.template, Type::TEXT),
            (&stored.target_kind, Type::TEXT),
            (&stored.target_id, Type::TEXT),
            (&stored.hash, Type::TEXT),
            (&stored.version, Type::INT4),
            (&stored.status, Type::TEXT),
            (&stored.missing, Type::JSONB),
            (&now, Type::TEXT),
        ];
        let rows = source.rows(REFRESH, &binds).await?;
        let [row] = rows.as_slice() else {
            return Ok(false);
        };
        self.resolved_at = get(row, 0)?;
        Ok(true)
    }

    /// The event that names an item as it is published. None for one that has a title: an item made
    /// by hand has its own id for one.
    pub fn naming(&self) -> Result<Option<(&'static str, Value)>, Error> {
        let titled = self.item.as_ref().is_none_or(|item| item.title != self.id);
        if titled {
            return Ok(None);
        }
        let identity = self.resolved.as_ref().ok_or(Error::State)?;
        let at = self.resolved_at.as_deref().ok_or(Error::State)?;
        Ok(Some((NAMED, named(&self.id, identity, at))))
    }
}

/// Those of these items that there are, in no order. Their display identities are
/// unavailable until they are judged.
pub async fn find(source: &impl Rows, ids: &[String]) -> Result<Vec<Found>, Error> {
    let collation = Collation::new().map_err(|_| Error::State)?;
    let rows = source.rows(FIND, &[(&ids, Type::TEXT_ARRAY)]).await?;
    rows.iter().map(|row| Found::read(row, collation)).collect()
}

/// `publicationReadinessForRows`: what the display identity stored for each is worth.
/// One row that cannot be read, or an error, leaves all of them unavailable.
pub async fn judge(source: &impl Rows, found: &mut [Found]) -> Result<(), Error> {
    if found.iter().any(|one| one.item.is_none()) {
        return Ok(());
    }
    let comparable = found
        .iter_mut()
        .filter(|one| one.row.comparable(one.collation));
    let (judged, items): (Vec<_>, Vec<_>) = comparable
        .filter_map(|one| one.item.clone().map(|item| (one, item)))
        .unzip();
    if items.is_empty() {
        return Ok(());
    }
    let resolved = resolve(source, &items).await?;
    for (one, identity) in judged.into_iter().zip(resolved) {
        one.readiness = one.row.readiness(Some(&identity), one.collation);
        one.resolved = Some(identity);
    }
    Ok(())
}

/// What a blueprint asks of its items.
pub async fn rules(source: &impl Rows, blueprint: &str) -> Result<Rules, Error> {
    let rows = source.rows(RULES, &[(&blueprint, Type::TEXT)]).await?;
    let Some(row) = rows.first() else {
        return Ok(Rules::default());
    };
    Ok(Rules {
        status: get(row, 0)?,
        fields: get(row, 1)?,
        names: get::<Option<_>>(row, 2)?.unwrap_or_default(),
    })
}
