//! Publishing one draft Catalog Item. The display identity stored for an item that
//! has changed since is first resolved again, and stays so if the item is refused.
use super::{
    append,
    found::{Found, find, judge, rules},
    own,
};
use crate::{
    Candidate,
    item::{STREAM, State},
    publication::{self, FAILED, PUBLISHED, Readiness, Refused, Rules, Stored, allowed, titled},
};
use chase_sets_projection_runner::postgres::{Error, Handler, append::Context};
use serde_json::json;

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
    let mut found = find(handler, &[id.to_owned()]).await?;
    match judge(handler, &mut found).await {
        Err(Error::State) => {}
        judged => {
            own(handler, judged).await?;
        }
    }
    let Some(found) = found.first_mut() else {
        return Ok(publication::candidate(id, None));
    };
    let mut candidate = publication::candidate(id, Some((&found.row, &found.readiness)));
    if !candidate.ready() {
        return Ok(candidate);
    }
    match command(handler, context, found).await {
        Ok(()) => publication::published(&mut candidate),
        Err(Stop::Refused(refused)) => refused.tell(&mut candidate),
        Err(Stop::Error(error)) => return Err(error),
    }
    Ok(candidate)
}

/// `PublishCatalogItem`.
async fn command(
    handler: &mut Handler<'_>,
    context: &Context,
    found: &mut Found,
) -> Result<(), Stop> {
    let failed = || Refused::from(FAILED);
    let stream = format!("{STREAM}{}", found.id);
    let history = handler.target_stream(&stream).await;
    let history = own(handler, history).await?.ok_or_else(failed)?;
    let state = State::read(&history).map_err(Refused::from)?;
    // Those of the blueprint its stream names, which its row may not name yet.
    let rules = match &state.blueprint {
        None => Rules::default(),
        named if *named == found.row.blueprint => found.row.rules.clone(),
        Some(blueprint) => rules(handler, blueprint).await?,
    };
    allowed(&state, &rules)?;
    let item = found.item.as_ref();
    found.row.shows(item, &state, found.collation)?;
    if found.readiness == Readiness::Outdated {
        refresh(handler, found).await?;
    }
    if found.readiness != Readiness::Current {
        return Err(Refused::Identity(found.readiness.clone()).into());
    }
    titled(found.resolved.as_ref().ok_or(Error::State)?)?;
    let payload = json!({ "blueprintId": state.blueprint });
    let events = found.naming()?.into_iter().chain([(PUBLISHED, payload)]);
    if !append(handler, context, &stream, &history, events).await? {
        return Err(failed().into());
    }
    Ok(())
}

/// Stores what the item resolves to now. Rows that moved since they were read are an
/// error that has the item read again.
async fn refresh(handler: &Handler<'_>, found: &mut Found) -> Result<(), Stop> {
    let identity = found.resolved.as_ref().ok_or(Error::State)?;
    // The row of a language that is not written as it is normalized is not the
    // identity's.
    if identity.language != found.row.language {
        return Err(Refused::Identity(Readiness::Outdated).into());
    }
    let stored = Stored::of(identity);
    if !found.refresh(handler).await? {
        return Err(Error::Database.into());
    }
    found.row.stored = Some(stored);
    found.readiness = found
        .row
        .readiness(found.resolved.as_ref(), found.collation);
    Ok(())
}
