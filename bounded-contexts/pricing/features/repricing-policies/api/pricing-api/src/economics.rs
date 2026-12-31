//! The Economics of a seller's stock, from the rows that Pricing and Commercial Terms have of it. Which
//! rows, and what they come to, is `economics-resolver-native`'s.

use chase_sets_api_mounts::Failed;
use chase_sets_event_store::{DbError, Param, Pool, StoreError, read_stream};
use chase_sets_pricing_economics_resolver::{
    Place, Refused, Request, Resolution,
    postgres::{self, Source, Statement},
};
use serde_json::Value;
use tokio_postgres::Row;

/// Where the rows are.
#[derive(Clone, Copy)]
pub struct Economics<'a> {
    pub db: &'a Pool,
    pub terms: &'a Pool,
}

/// Why a page of rows was not read.
pub struct Unread(Failed);

impl From<postgres::Error> for Unread {
    fn from(_: postgres::Error) -> Self {
        Self(chase_sets_api_mounts::rows::unread())
    }
}

impl From<DbError> for Unread {
    fn from(error: DbError) -> Self {
        Self(error.into())
    }
}

impl From<StoreError> for Unread {
    fn from(error: StoreError) -> Self {
        Self(error.into())
    }
}

async fn rows(db: &Pool, (sql, params): Statement<'_>) -> Result<Vec<Row>, Unread> {
    let params: Vec<Param<'_>> = params.iter().map(postgres::Param::typed).collect();
    Ok(db.session().await?.query(sql, &params).await?)
}

impl Source for Economics<'_> {
    type Error = Unread;

    async fn rows(&self, statement: Statement<'_>) -> Result<Vec<Row>, Unread> {
        rows(self.db, statement).await
    }

    async fn events(&self, stream: &str) -> Result<Vec<(String, Value)>, Unread> {
        let mut session = self.db.session().await?;
        let events = read_stream(&mut session, stream, usize::MAX).await?;
        let events = events.into_iter().map(|event| (event.kind, event.payload));
        Ok(events.collect())
    }

    /// Without Commercial Terms nobody's are known, and the rest of an answer is told all the same.
    async fn terms(&self, [first, second]: [Statement<'_>; 2]) -> Result<[Vec<Row>; 2], Unread> {
        let read = async {
            let first = rows(self.terms, first).await?;
            Ok([first, rows(self.terms, second).await?])
        };
        Ok(read.await.unwrap_or_else(|Unread(error)| {
            tracing::warn!(
                r#type = "pricing.economics.terms-read-failed",
                reason = %error,
                "What sellers are charged could not be read."
            );
            [Vec::new(), Vec::new()]
        }))
    }
}

impl Economics<'_> {
    /// Each request's Economics at `at`, or why they cannot be told.
    pub async fn resolve(
        &self,
        at: &str,
        requests: &[Request],
    ) -> Result<Vec<Result<Resolution, Refused>>, Failed> {
        let resolved = postgres::resolve_shown(self, at, requests).await;
        resolved.map_err(|Unread(failed)| failed)
    }

    /// `resolve` of one request, where the seller sells.
    pub async fn resolve_in(
        &self,
        place: &Place,
        at: &str,
        request: Request,
    ) -> Result<Result<Resolution, Refused>, Failed> {
        let resolved = postgres::resolve_shown_in(self, place, at, &[request]).await;
        let mut resolved = resolved.map_err(|Unread(failed)| failed)?;
        resolved
            .pop()
            .ok_or_else(|| Failed("a request has no answer".into()))
    }
}
