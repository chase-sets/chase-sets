//! Publishing one draft Catalog Item. The display identity stored for an item that
//! has changed since is first resolved again, and stays so if the item is refused.
use super::{append, get, own};
use crate::{
    Candidate,
    item::{STREAM, State},
    publication::{
        self, FAILED, PUBLISHED, Readiness, Refused, Row, Rules, Stored, published, titled,
    },
};
use chase_sets_catalog_admin_item_runner::{
    Collation, history::Item, identity::Identity, postgres::resolve,
};
use chase_sets_projection_runner::postgres::{
    Error, Handler,
    append::{Context, now},
};
use serde_json::{Value, json};

/// `listCatalogItemsForBulkPublish` and `loadCatalogItemPublicationIdentityRows` of
/// one item, with the version of each row a refresh is guarded by.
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
       identity.missing_tokens
     FROM catalog_items AS item
     LEFT JOIN catalog_blueprints AS blueprint ON blueprint.blueprint_id = item.blueprint_id
     LEFT JOIN catalog_item_display_identities AS identity
       ON identity.catalog_item_id = item.catalog_item_id
      AND identity.language_code = item.language_code
     WHERE item.catalog_item_id = $1";
/// `getCatalogItemPublicationBlueprint`.
const RULES: &str = "SELECT status, field_rules FROM catalog_blueprints WHERE blueprint_id = $1";
/// The guarded write of `resolveAndPersistCatalogItemDisplayIdentity`.
const REFRESH: &str = "UPDATE catalog_item_display_identities AS identity
     SET title = $5, subtitle = $6, display_template_key = $7, display_template_target_kind = $8,
       display_template_target_id = $9, display_identity_hash = $10, resolver_version = $11,
       resolution_status = $12, missing_tokens = $13, resolved_at = $14::text::timestamptz,
       updated_at = $14::text::timestamptz
     FROM catalog_items AS item
     WHERE identity.catalog_item_id = $1 AND identity.language_code = $2
       AND item.catalog_item_id = identity.catalog_item_id
       AND item.xmin::text = $3 AND identity.xmin::text = $4";

/// Why an item is not published: a refusal its job tells, or an error of the job's.
enum Stop {
    Refused(Refused),
    Error(Error),
}

impl From<Refused> for Stop {
    fn from(refused: Refused) -> Self {
        Self::Refused(refused)
    }
}

impl From<Error> for Stop {
    fn from(error: Error) -> Self {
        Self::Error(error)
    }
}

/// `publishBulk` of one item.
pub(super) async fn publish(
    handler: &mut Handler<'_>,
    context: &Context,
    id: &str,
) -> Result<Candidate, Error> {
    let Some(mut found) = Found::read(handler, id).await? else {
        return Ok(publication::candidate(id, None));
    };
    let mut candidate = publication::candidate(id, Some((&found.row, &found.readiness)));
    if !candidate.ready() {
        return Ok(candidate);
    }
    match found.publish(handler, context, id).await {
        Ok(()) => published(&mut candidate),
        Err(Stop::Refused(refused)) => refused.tell(&mut candidate),
        Err(Stop::Error(error)) => return Err(error),
    }
    Ok(candidate)
}

/// What is read of an item before its stream.
struct Found {
    row: Row,
    item: Option<Item>,
    resolved: Option<Identity>,
    readiness: Readiness,
    /// Which versions the item's row and its display identity's had.
    versions: (String, Option<String>),
    collation: Collation,
}

impl Found {
    async fn read(handler: &Handler<'_>, id: &str) -> Result<Option<Self>, Error> {
        let collation = Collation::new().map_err(|_| Error::State)?;
        let statement = handler.prepare(FIND).await?;
        let rows = handler.query(&statement, &[&id]).await?;
        let Some(found) = rows.first() else {
            return Ok(None);
        };
        let versions = (get(found, 9)?, get(found, 14)?);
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
            },
            providers: get(found, 13)?,
            stored,
        };
        let item = row.item(id);
        let resolved = match item.as_ref().filter(|_| row.comparable(collation)) {
            None => None,
            Some(item) => match resolve(handler, item).await {
                Err(Error::State) => None,
                resolved => own(handler, resolved).await?,
            },
        };
        Ok(Some(Self {
            readiness: row.readiness(resolved.as_ref(), collation),
            row,
            item,
            resolved,
            versions,
            collation,
        }))
    }

    /// `PublishCatalogItem`.
    async fn publish(
        &mut self,
        handler: &mut Handler<'_>,
        context: &Context,
        id: &str,
    ) -> Result<(), Stop> {
        let failed = || Refused::from(FAILED);
        let stream = format!("{STREAM}{id}");
        let history = handler.target_stream(&stream).await;
        let history = own(handler, history).await?.ok_or_else(failed)?;
        let state = State::read(&history).map_err(Refused::from)?;
        let rules = self.rules(handler, &state).await?;
        self.row
            .command(self.item.as_ref(), &state, &rules, self.collation)?;
        if self.readiness == Readiness::Outdated {
            self.refresh(handler, id).await?;
        }
        if self.readiness != Readiness::Current {
            return Err(Refused::Identity(self.readiness.clone()).into());
        }
        titled(self.resolved.as_ref().ok_or(Error::State)?)?;
        let payload = json!({ "blueprintId": state.blueprint });
        if !append(handler, context, &stream, &history, PUBLISHED, payload).await? {
            return Err(failed().into());
        }
        Ok(())
    }

    /// Those of the blueprint its stream names, which its row may not name yet.
    async fn rules(&self, handler: &Handler<'_>, state: &State) -> Result<Rules, Error> {
        let Some(blueprint) = &state.blueprint else {
            return Ok(Rules::default());
        };
        if self.row.blueprint.as_ref() == Some(blueprint) {
            return Ok(self.row.rules.clone());
        }
        let statement = handler.prepare(RULES).await?;
        let rows = handler.query(&statement, &[blueprint]).await?;
        let Some(row) = rows.first() else {
            return Ok(Rules::default());
        };
        Ok(Rules {
            status: get(row, 0)?,
            fields: get(row, 1)?,
        })
    }

    /// Stores what the item resolves to now. Rows that moved since they were read
    /// are an error that has the item read again.
    async fn refresh(&mut self, handler: &Handler<'_>, id: &str) -> Result<(), Stop> {
        let identity = self.resolved.as_ref().ok_or(Error::State)?;
        // The row of a language that is not written as it is normalized is not
        // the identity's.
        if identity.language != self.row.language {
            return Err(Refused::Identity(Readiness::Outdated).into());
        }
        let stored = Stored::of(identity);
        let statement = handler.prepare(REFRESH).await?;
        let refreshed = handler
            .execute(
                &statement,
                &[
                    &id,
                    &identity.language,
                    &self.versions.0,
                    &self.versions.1,
                    &stored.title,
                    &stored.subtitle,
                    &stored.template,
                    &stored.target_kind,
                    &stored.target_id,
                    &stored.hash,
                    &stored.version,
                    &stored.status,
                    &stored.missing,
                    &now()?,
                ],
            )
            .await?;
        if refreshed != 1 {
            return Err(Error::Database.into());
        }
        self.row.stored = Some(stored);
        self.readiness = self.row.readiness(self.resolved.as_ref(), self.collation);
        Ok(())
    }
}
