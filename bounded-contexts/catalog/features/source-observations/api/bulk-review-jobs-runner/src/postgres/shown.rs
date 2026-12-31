//! What a preview asks of the rows that Catalog's read models show, on the connection of whoever
//! asks. It writes nothing and holds up nobody.
use super::{
    get,
    promotion::{
        ACTIVE, ATTRIBUTED, DRAFT, HAVING, HOLDER, ITEM_HOLDERS, KEYED, OBSERVATION, PRINTS,
        PRODUCT_HOLDERS, VERSIONS, attributes, observation, print, version,
    },
    targets::{self, Asks},
};
use crate::promotion::{
    Entry,
    apply::Fault,
    discovery::Reads,
    duplicate::{Items, Level, Print, PrintsOf},
    keys::{Key, Pair},
    mapping::{Ids, Table},
    preview::Shown,
    profile::{Version, small},
    reference::{RECORDS, Records},
    session::Write,
    source::Revision,
};
use chase_sets_catalog_admin_item_runner::{
    history::Item,
    identity::Identity,
    postgres::{Bind, Rows, resolve, stored},
};
use chase_sets_catalog_set_keys as set_keys;
use chase_sets_projection_runner::postgres::Error;
use serde_json::Value;
use tokio::sync::Mutex;
use tokio_postgres::{Row, types::Type};

/// Catalog's database, which `A` asks.
pub struct Lookups<'a, A>(pub &'a mut A);

impl<A: Asks> Lookups<'_, A> {
    async fn ids(
        &mut self,
        sql: &'static str,
        binds: &[Bind<'_>],
    ) -> Result<Vec<String>, A::Error> {
        let rows = self.0.ask(sql, binds).await?;
        let ids: Result<_, Error> = rows.iter().map(|row| get(row, 0)).collect();
        Ok(ids?)
    }

    async fn first(
        &mut self,
        sql: &'static str,
        binds: &[Bind<'_>],
    ) -> Result<Option<String>, A::Error> {
        Ok(self.ids(sql, binds).await?.into_iter().next())
    }

    /// Has `read` ask through a shared reference, one question after another. A database that fails
    /// is told by its own error.
    async fn shared<T>(
        &mut self,
        read: impl AsyncFnOnce(&Shared<'_, A>) -> Result<T, Error>,
    ) -> Result<T, A::Error> {
        let shared = Shared(Mutex::new((&mut *self.0, None)));
        let told = read(&shared).await;
        match shared.0.into_inner().1 {
            Some(error) => Err(error),
            None => Ok(told?),
        }
    }
}

struct Shared<'a, A: Asks>(Mutex<(&'a mut A, Option<A::Error>)>);

impl<A: Asks> Rows for Shared<'_, A> {
    async fn rows(&self, sql: &'static str, binds: &[Bind<'_>]) -> Result<Vec<Row>, Error> {
        let mut inner = self.0.lock().await;
        let (db, failed) = &mut *inner;
        db.ask(sql, binds).await.map_err(|error| {
            *failed = Some(error);
            Error::State
        })
    }
}

impl<A: Asks> Reads for Lookups<'_, A> {
    type Error = A::Error;

    async fn stream(&mut self, stream: &str) -> Result<Vec<Entry>, A::Error> {
        targets::stream(self.0, stream).await
    }

    async fn locate(&mut self, key: &Key) -> Result<Vec<String>, A::Error> {
        targets::locate(self.0, key).await
    }
}

impl<A: Asks> Records for Lookups<'_, A> {
    async fn keyed(&mut self, of: &str, key: &str, open: bool) -> Result<Option<String>, A::Error> {
        let binds: [Bind<'_>; 3] = [(&of, Type::TEXT), (&key, Type::TEXT), (&open, Type::BOOL)];
        self.first(KEYED, &binds).await
    }

    async fn attributed(
        &mut self,
        of: &str,
        attribute: &str,
        value: &str,
        open: bool,
    ) -> Result<Vec<(String, Value)>, A::Error> {
        let binds: [Bind<'_>; 4] = [
            (&of, Type::TEXT),
            (&attribute, Type::TEXT),
            (&value, Type::TEXT),
            (&open, Type::BOOL),
        ];
        let rows = self.0.ask(ATTRIBUTED, &binds).await?;
        let read: Result<_, Error> = rows.iter().map(attributes).collect();
        Ok(read?)
    }

    /// Nobody who only looks appends, creates sets or sends several statements at once.
    async fn append(&mut self, _: Write) -> Result<(), A::Error> {
        Err(Error::State.into())
    }

    async fn lease_sets(&mut self) -> Result<bool, A::Error> {
        Err(Error::State.into())
    }

    async fn rows(&mut self, sql: &'static str, binds: &[&str]) -> Result<Vec<Value>, A::Error> {
        set_keys::Reads::rows(self, sql, binds).await
    }

    async fn batch(&mut self, _: &'static str) -> Result<(), A::Error> {
        Err(Error::State.into())
    }
}

impl<A: Asks> set_keys::Reads for Lookups<'_, A> {
    type Error = A::Error;

    async fn rows(&mut self, sql: &'static str, binds: &[&str]) -> Result<Vec<Value>, A::Error> {
        let binds: Vec<Bind<'_>> = binds.iter().map(|bind| (bind as _, Type::TEXT)).collect();
        let rows = self.0.ask(sql, &binds).await?;
        let read = |row| Ok(get::<Option<Value>>(row, 0)?.unwrap_or_default());
        let read: Result<_, Error> = rows.iter().map(read).collect();
        Ok(read?)
    }

    async fn batch(&mut self, _: &'static str) -> Result<(), A::Error> {
        Err(Error::State.into())
    }

    async fn history(&mut self, record: &str) -> Result<Vec<(String, Value)>, A::Error> {
        let history = self.stream(&format!("{RECORDS}{record}")).await?;
        let history = history.into_iter();
        Ok(history.map(|entry| (entry.kind, entry.payload)).collect())
    }
}

impl<A: Asks> Items for Lookups<'_, A> {
    async fn holders(&mut self, level: Level, keys: &[Pair]) -> Result<Vec<String>, A::Error> {
        let sql = match level {
            Level::Item => ITEM_HOLDERS,
            Level::Product => PRODUCT_HOLDERS,
        };
        let providers: Vec<&str> = keys.iter().map(|key| key.provider.as_str()).collect();
        let externals: Vec<&str> = keys.iter().map(|key| key.external.as_str()).collect();
        let binds: [Bind<'_>; 2] = [
            (&providers, Type::TEXT_ARRAY),
            (&externals, Type::TEXT_ARRAY),
        ];
        self.ids(sql, &binds).await
    }

    async fn holder(&mut self, key: &Pair) -> Result<Option<String>, A::Error> {
        let binds: [Bind<'_>; 2] = [(&key.provider, Type::TEXT), (&key.external, Type::TEXT)];
        self.first(HOLDER, &binds).await
    }

    async fn having(&mut self, language: &str, fields: &Value) -> Result<Vec<String>, A::Error> {
        let binds: [Bind<'_>; 2] = [(&language, Type::TEXT), (fields, Type::JSONB)];
        self.ids(HAVING, &binds).await
    }

    async fn draft(
        &mut self,
        language: &str,
        tags: &Value,
        fields: &Value,
    ) -> Result<Option<String>, A::Error> {
        let binds: [Bind<'_>; 3] = [
            (&language, Type::TEXT),
            (tags, Type::JSONB),
            (fields, Type::JSONB),
        ];
        self.first(DRAFT, &binds).await
    }

    async fn prints(&mut self, asked: PrintsOf<'_>) -> Result<Vec<Print>, A::Error> {
        let [item, link] = asked.begins;
        let binds: [Bind<'_>; 5] = [
            (&asked.items, Type::TEXT_ARRAY),
            (&asked.provider, Type::TEXT),
            (&item, Type::TEXT),
            (&link, Type::TEXT),
            (&asked.art, Type::TEXT),
        ];
        let rows = self.0.ask(PRINTS, &binds).await?;
        let read: Result<_, Error> = rows.iter().map(print).collect();
        Ok(read?)
    }
}

impl<A: Asks> Ids for Lookups<'_, A> {
    type Error = A::Error;

    async fn active(&mut self, keys: &[(Table, &str)]) -> Result<Vec<Option<String>>, A::Error> {
        let (tables, keys): (Vec<_>, Vec<_>) =
            keys.iter().map(|(table, key)| (table.name(), *key)).unzip();
        let binds: [Bind<'_>; 2] = [(&tables, Type::TEXT_ARRAY), (&keys, Type::TEXT_ARRAY)];
        let rows = self.0.ask(ACTIVE, &binds).await?;
        let ids: Result<_, Error> = rows.iter().map(|row| get(row, 0)).collect();
        Ok(ids?)
    }
}

impl<A: Asks> Shown for Lookups<'_, A>
where
    A::Error: Fault,
{
    type Fault = A::Error;

    async fn observation(&mut self, id: &str) -> Result<Option<Revision>, A::Error> {
        let rows = self.0.ask(OBSERVATION, &[(&id, Type::TEXT)]).await?;
        let found = rows.first().map(observation).transpose()?;
        Ok(found.map(|found| found.row))
    }

    async fn versions(&mut self, provider: &str) -> Result<Vec<Version>, A::Error> {
        let rows = self
            .0
            .ask(VERSIONS, &[(&small(provider), Type::TEXT)])
            .await?;
        rows.iter().map(version).collect()
    }

    async fn item(&mut self, id: &str) -> Result<Option<Item>, A::Error> {
        self.shared(async |db| stored(db, id).await).await
    }

    async fn identity(&mut self, item: &Item) -> Result<Identity, A::Error> {
        let items = std::slice::from_ref(item);
        let found = self.shared(async |db| resolve(db, items).await).await?;
        Ok(found.into_iter().next().ok_or(Error::State)?)
    }
}
