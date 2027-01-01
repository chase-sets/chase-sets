//! The sizes an environment begins with: `seedProductMeasureProfiles`. Each bootstrap makes those that were never
//! made, and no other value for one that was: that is changed with the operators' tools. No route leads here.

use super::{CREATED, LOCK, Profile, STREAM, State, listed, rows, save, told};
use crate::{
    Stop,
    command::{Commands, Seen},
    keys::Open,
};
use chase_sets_api_mounts::{Commits, Failed};
use chase_sets_event_store::{Context, Pool, StoreError, Type, column, create_id};
use std::collections::HashMap;

/// `seededProductMeasureProfiles`
const IN_CODE: &str = include_str!("../first/measures.json");

const MADE: &str =
    "SELECT DISTINCT stream_id FROM event_store_events WHERE event_type = $1 ORDER BY stream_id";

/// How many were missing, and are there now.
pub async fn make_sure(db: &Pool) -> Result<usize, Failed> {
    let in_code: Vec<Profile> = serde_json::from_str(IN_CODE).expect("the profiles are JSON");
    make(db, in_code).await.map_err(|stop| match stop {
        Stop::Failed(failed) => failed,
        Stop::Told(_) => Failed("a profile was changed meanwhile or cannot be one".into()),
    })
}

/// `seedProfiles`
async fn make(pool: &Pool, in_code: Vec<Profile>) -> Result<usize, Stop> {
    // Nobody in particular does it, as in the TypeScript seed.
    let context = Context {
        tenant_id: create_id("tnt"),
        performed_by_user_id: create_id("usr"),
        for_account_id: create_id("acc"),
        trace: None,
    };
    let commands = Commands {
        db: pool,
        requests: pool,
        context,
        commits: &Commits::default(),
    };
    let Open(mut db) = Open::begin(pool).await?;
    db.batch(LOCK).await?;
    let holders = rows(listed(&mut db).await?)?.into_iter();
    let holders: HashMap<_, _> = holders.map(|row| (row.key, row.profile_id)).collect();
    let mut made = 0;
    for profile in in_code {
        let profile = profile.normalized()?;
        let id = &profile.profile_id;
        let stream = format!("{STREAM}{id}");
        let seen = Seen::<State>::on(&mut db, &stream).await?;
        let holder = holders.get(&profile.key);
        if seen.now.is_some() || holder.is_some_and(|holder| holder != id) {
            continue;
        }
        let event = told(CREATED, &profile, 1);
        let stored = commands.append_on(&mut db, &stream, seen.version, [event]);
        stored.await?;
        made += 1;
    }
    // A release from before the events wrote its own values over the rows. The events have the right ones.
    let streams = db.query(MADE, &[(&CREATED, Type::TEXT)]);
    for row in &streams.await? {
        let stream: String = column(row, 0)?;
        let seen = Seen::<State>::on(&mut db, &stream).await?;
        let state = seen.now.ok_or(StoreError::History)?;
        save(&mut db, &state.profile()?, &state).await?;
    }
    db.commit().await?;
    Ok(made)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn the_profiles_in_the_code_are_as_they_are_stored() {
        let all: Vec<Profile> = serde_json::from_str(IN_CODE).unwrap();
        let keys: HashSet<&str> = all.iter().map(|one| one.key.as_str()).collect();
        assert!(all.len() > 10 && keys.len() == all.len());
        for one in all {
            assert_eq!(one.clone().normalized().unwrap(), one);
        }
    }
}
