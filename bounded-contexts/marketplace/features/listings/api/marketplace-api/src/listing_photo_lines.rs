//! Whose turn it is to have a photo made: `listing-photo-line.ts`. One photo of this host is read or
//! written at a time, because a large one needs most of the memory a host has.

use std::{
    sync::{Mutex, MutexGuard, PoisonError},
    time::Duration,
};
use tokio::{
    sync::{Mutex as Turns, MutexGuard as Turn},
    time::{Instant, timeout_at},
};

/// The requests in one line, the one being worked on included.
#[derive(Debug)]
struct Line {
    places: usize,
    /// How many of them one account may have.
    own: usize,
    /// How long one keeps its place before no further photo of it is begun.
    within: Option<Duration>,
    taken: Mutex<Vec<String>>,
}

/// An upload holds its files while it waits, so few wait. One account cannot take the last place. The
/// photo being made at the limit is finished first, and the answer still has to arrive within the minute
/// a proxy commonly waits.
const UPLOADS: (usize, usize, Option<Duration>) = (3, 2, Some(Duration::from_secs(40)));
/// A download holds nothing while it waits.
const DOWNLOADS: (usize, usize, Option<Duration>) = (10, 5, None);

/// Both lines, whose requests take the same turns.
#[derive(Debug)]
pub struct Lines {
    turns: Turns<()>,
    uploads: Line,
    downloads: Line,
}

/// A place in a line, which is given back once this is dropped.
#[derive(Debug)]
pub struct Place<'a> {
    lines: &'a Lines,
    line: &'a Line,
    account: &'a str,
    until: Option<Instant>,
}

impl Line {
    const fn new((places, own, within): (usize, usize, Option<Duration>)) -> Self {
        Self {
            places,
            own,
            within,
            taken: Mutex::new(Vec::new()),
        }
    }

    fn taken(&self) -> MutexGuard<'_, Vec<String>> {
        self.taken.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// None where the line is full, or the account has as many places in it as it may.
    fn place<'a>(&'a self, lines: &'a Lines, account: &'a str) -> Option<Place<'a>> {
        let mut taken = self.taken();
        let own = taken.iter().filter(|taken| *taken == account).count();
        if taken.len() >= self.places || own >= self.own {
            return None;
        }
        taken.push(account.to_owned());
        Some(Place {
            lines,
            line: self,
            account,
            until: self.within.map(|within| Instant::now() + within),
        })
    }
}

impl Lines {
    pub fn new() -> Self {
        Self {
            turns: Turns::new(()),
            uploads: Line::new(UPLOADS),
            downloads: Line::new(DOWNLOADS),
        }
    }

    pub fn upload<'a>(&'a self, account: &'a str) -> Option<Place<'a>> {
        self.uploads.place(self, account)
    }

    pub fn download<'a>(&'a self, account: &'a str) -> Option<Place<'a>> {
        self.downloads.place(self, account)
    }
}

impl Place<'_> {
    /// Waits for the turn of one photo, in the order they were asked for. None once the request has had its
    /// time.
    pub async fn turn(&self) -> Option<Turn<'_, ()>> {
        let turn = self.lines.turns.lock();
        match self.until {
            None => Some(turn.await),
            Some(until) if Instant::now() >= until => None,
            Some(until) => timeout_at(until, turn).await.ok(),
        }
    }
}

impl Drop for Place<'_> {
    fn drop(&mut self) {
        let mut taken = self.line.taken();
        if let Some(at) = taken.iter().position(|taken| taken == self.account) {
            taken.swap_remove(at);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::time::{advance, pause, timeout};

    #[tokio::test]
    async fn an_account_takes_no_more_than_its_places() {
        let lines = Lines::new();
        let own = [lines.upload("acc_1"), lines.upload("acc_1")];
        assert!(own.iter().all(Option::is_some));
        assert!(lines.upload("acc_1").is_none());
        let other = lines.upload("acc_2");
        assert!(other.is_some() && lines.upload("acc_3").is_none());
        // Those who take one away have places of their own.
        let away: Vec<_> = (0..11)
            .map(|at| lines.download(["acc_1", "acc_2", "acc_3"][at / 5]))
            .collect();
        assert_eq!(away.iter().flatten().count(), 10);
        assert!(lines.download("acc_3").is_none());
        drop(own);
        let again = [lines.upload("acc_3"), lines.upload("acc_1")];
        assert!(again.iter().all(Option::is_some));
        assert!(lines.upload("acc_2").is_none());
    }

    #[tokio::test]
    async fn a_photo_waits_for_the_one_before_it_until_its_time_is_up() {
        pause();
        let lines = Lines::new();
        let (first, second) = (lines.upload("acc_1"), lines.upload("acc_2"));
        let (first, second) = (first.unwrap(), second.unwrap());
        let away = lines.download("acc_3").unwrap();
        let turn = first.turn().await.unwrap();
        assert!(
            timeout(Duration::from_secs(39), second.turn())
                .await
                .is_err()
        );
        // Its next photo is not begun, and neither is that of the one whose turn it was.
        assert!(second.turn().await.is_none());
        drop(turn);
        assert!(first.turn().await.is_none());
        assert!(second.turn().await.is_none());
        // One that is taken away waits for as long as it lasts.
        advance(Duration::from_secs(600)).await;
        assert!(away.turn().await.is_some());
    }

    #[tokio::test]
    async fn turns_go_in_the_order_they_were_asked_for() {
        let lines = Lines::new();
        let places = ["acc_1", "acc_2"].map(|account| lines.download(account).unwrap());
        let turn = places[0].turn().await;
        let order = Mutex::new(Vec::new());
        let take = async |at: usize| {
            let _turn = places[at].turn().await;
            order.lock().unwrap().push(at);
        };
        tokio::join!(take(1), take(0), async { drop(turn) });
        assert_eq!(*order.lock().unwrap(), [1, 0]);
    }
}
