use super::*;
use crate::tests::fixture;
use std::collections::HashMap;

#[derive(Default)]
pub(super) struct Recorder {
    rows: HashMap<(String, String, i32), Cursor>,
    reject_save: bool,
}

impl Recorder {
    pub(super) fn load(&self, key: &str, event: &str, ordinal: i32) -> Option<Cursor> {
        self.rows
            .get(&(key.into(), event.into(), ordinal))
            .map(|row| Cursor {
                id: row.id.clone(),
                completed: row.completed,
            })
    }

    pub(super) fn save(
        &mut self,
        key: &str,
        event: &str,
        ordinal: i32,
        cursor: Cursor,
    ) -> Result<(), Error> {
        if self.reject_save {
            return Err(Error::Database);
        }
        self.rows
            .insert((key.into(), event.into(), ordinal), cursor);
        Ok(())
    }

    fn handler<'a>(&'a mut self, key: &'static str, event: &'a str) -> Handler<'a> {
        let mut replay = fixture();
        replay.checkpoint = key;
        Handler::with_store(Store::Recording(self), &|| true, None, event, &replay, true)
    }
}

fn cursor(id: &str, completed: bool) -> Cursor {
    Cursor {
        id: Some(id.into()),
        completed,
    }
}

#[tokio::test]
async fn resumes_partial_site_after_completed_site_without_charging_it_twice() {
    let mut store = Recorder::default();
    let key = fixture().checkpoint;
    let mut first = store.handler(key, "event");
    assert_eq!(first.remaining(), Some(500));
    let missing = first.next_cursor().await.unwrap();
    assert!(missing.id.is_none() && !missing.completed);
    first.save_cursor(cursor("a", true), 100).await.unwrap();
    assert_eq!(first.remaining(), Some(400));
    assert!(first.next_cursor().await.unwrap().id.is_none());
    first.save_cursor(cursor("b", false), 400).await.unwrap();
    assert_eq!(first.remaining(), Some(0));
    assert!(matches!(first.next_cursor().await, Err(Error::State)));
    assert_eq!(
        first.finish(),
        Ok((
            SubscriptionHandlerProgress::CascadeIncomplete { refreshed: 500 },
            true
        ))
    );
    assert_eq!(
        store.load(key, "event", 0).unwrap().id.as_deref(),
        Some("a")
    );
    assert_eq!(
        store.load(key, "event", 1).unwrap().id.as_deref(),
        Some("b")
    );

    let mut resumed = store.handler(key, "event");
    let done = resumed.next_cursor().await.unwrap();
    assert!(done.completed);
    assert_eq!(done.id.as_deref(), Some("a"));
    assert_eq!(resumed.remaining(), Some(500));
    assert_eq!(resumed.save_cursor(done, 0).await, Err(Error::State));
    let partial = resumed.next_cursor().await.unwrap();
    assert!(!partial.completed);
    assert_eq!(partial.id.as_deref(), Some("b"));
    assert!(matches!(resumed.next_cursor().await, Err(Error::State)));
    resumed.save_cursor(cursor("c", true), 1).await.unwrap();
    assert_eq!(resumed.remaining(), Some(499));
    assert_eq!(
        resumed.finish(),
        Ok((
            SubscriptionHandlerProgress::Complete {
                output_global_positions: None
            },
            true
        ))
    );
    assert_eq!(store.rows.len(), 2);
    let last = store.load(key, "event", 1).unwrap();
    assert!(last.completed);
    assert_eq!(last.id.as_deref(), Some("c"));
}

#[tokio::test]
async fn refuses_over_budget_before_persisting_or_finishing_the_site() {
    let mut store = Recorder::default();
    let mut handler = store.handler(fixture().checkpoint, "event");
    handler.next_cursor().await.unwrap();
    handler.save_cursor(cursor("a", true), 500).await.unwrap();
    assert_eq!(handler.remaining(), Some(0));
    handler.next_cursor().await.unwrap();
    assert_eq!(
        handler.save_cursor(cursor("b", true), 1).await,
        Err(Error::State)
    );
    assert_eq!(handler.finish(), Err(Error::State));
    assert_eq!(store.rows.len(), 1);
}

#[tokio::test]
async fn allowance_caps_refreshes_and_an_unrefreshed_site_stays_pending() {
    let mut store = Recorder::default();
    let key = fixture().checkpoint;
    let mut shared = store.handler(key, "event").with_allowance(0);
    assert_eq!(shared.allowance(), Some(0));
    assert_eq!(shared.remaining(), Some(500));
    let site = shared.next_cursor().await.unwrap();
    assert_eq!(
        shared.save_cursor(cursor("a", false), 1).await,
        Err(Error::State)
    );
    assert!(store.rows.is_empty());

    let mut shared = store.handler(key, "event").with_allowance(0);
    shared.next_cursor().await.unwrap();
    shared
        .save_cursor(
            Cursor {
                id: site.id,
                completed: false,
            },
            0,
        )
        .await
        .unwrap();
    assert_eq!(shared.refreshed(), 0);
    assert_eq!(
        shared.finish(),
        Ok((
            SubscriptionHandlerProgress::CascadeIncomplete { refreshed: 0 },
            true
        ))
    );

    let mut rest = store.handler(key, "event").with_allowance(120);
    assert_eq!(rest.allowance(), Some(120));
    rest.next_cursor().await.unwrap();
    rest.save_cursor(cursor("b", true), 120).await.unwrap();
    assert_eq!((rest.allowance(), rest.refreshed()), (Some(0), 120));
    assert!(rest.finish().is_ok());

    let capped = store.handler(key, "other").with_allowance(9_999);
    assert_eq!(capped.allowance(), Some(500));
}

#[tokio::test]
async fn rejected_save_cannot_consume_budget_or_finish_a_pending_site() {
    let mut store = Recorder {
        reject_save: true,
        ..Recorder::default()
    };
    let mut handler = store.handler(fixture().checkpoint, "event");
    handler.next_cursor().await.unwrap();
    assert_eq!(
        handler.save_cursor(cursor("a", true), 40).await,
        Err(Error::Database)
    );
    assert_eq!(handler.remaining(), Some(500));
    assert!(matches!(handler.next_cursor().await, Err(Error::State)));
    assert_eq!(handler.finish(), Err(Error::State));
    assert!(store.rows.is_empty());
}

#[tokio::test]
async fn isolates_the_same_ordinal_by_both_checkpoint_and_event() {
    let mut store = Recorder::default();
    let key = fixture().checkpoint;
    let other = "other:source:v9";
    let sites = [
        (key, "event", "a"),
        (other, "event", "b"),
        (key, "next", "c"),
    ];
    for (key, event, id) in sites {
        let mut handler = store.handler(key, event);
        assert!(handler.next_cursor().await.unwrap().id.is_none());
        handler.save_cursor(cursor(id, false), 1).await.unwrap();
        handler.finish().unwrap();
    }
    for (key, event, id) in sites {
        let mut handler = store.handler(key, event);
        let partial = handler.next_cursor().await.unwrap();
        assert_eq!(partial.id.as_deref(), Some(id));
        assert!(!partial.completed);
    }
}

#[tokio::test]
async fn a_site_says_whether_an_earlier_transaction_saved_it() {
    let mut store = Recorder::default();
    let key = fixture().checkpoint;
    let mut first = store.handler(key, "event");
    assert!(first.next_site().await.unwrap().is_none());
    // Left whole for a later transaction: nothing refreshed, but started.
    let untouched = Cursor {
        id: None,
        completed: false,
    };
    first.save_cursor(untouched, 0).await.unwrap();

    let mut later = store.handler(key, "event");
    let site = later.next_site().await.unwrap().unwrap();
    assert!(site.id.is_none() && !site.completed);
    later.save_cursor(cursor("a", true), 1).await.unwrap();

    let mut done = store.handler(key, "event");
    assert!(done.next_site().await.unwrap().unwrap().completed);
    assert!(done.finish().is_ok());
}

#[tokio::test]
async fn disabled_and_lost_lease_scopes_cannot_touch_cursors() {
    let mut store = Recorder::default();
    let replay = fixture();
    let mut disabled = Handler::with_store(
        Store::Recording(&mut store),
        &|| true,
        None,
        "event",
        &replay,
        false,
    );
    assert_eq!(disabled.remaining(), None);
    assert!(matches!(disabled.next_cursor().await, Err(Error::State)));
    assert_eq!(
        disabled.save_cursor(cursor("a", false), 1).await,
        Err(Error::State)
    );

    let active = std::cell::Cell::new(true);
    let held = || active.get();
    let mut handler = Handler::with_store(
        Store::Recording(&mut store),
        &held,
        None,
        "event",
        &replay,
        true,
    );
    handler.next_cursor().await.unwrap();
    active.set(false);
    assert_eq!(
        handler.save_cursor(cursor("a", false), 1).await,
        Err(Error::Lease)
    );
    assert!(matches!(handler.next_cursor().await, Err(Error::Lease)));
    assert_eq!(handler.finish(), Err(Error::Lease));
    assert!(store.rows.is_empty());
}
