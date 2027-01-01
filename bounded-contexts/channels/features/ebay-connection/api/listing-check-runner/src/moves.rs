//! Moving a seller's listings into eBay's Inventory API, which cannot be undone
//! (`domain/listing-move.ts` and `requestEbayMove`). A move is kept beside the check that
//! asked for it, and goes to eBay one request at a time.
use crate::offers::{count, identifier, numbers};
use chase_sets_channels_ebay::{Ebay, Listings};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::{
    collections::{HashMap, HashSet},
    mem,
    time::Duration,
};

/// The most listings eBay is asked for in one request.
const TOGETHER: usize = 5;
/// After this many requests without a clear answer, nothing more is asked for.
const UNCLEAR: u32 = 2;
/// What a check needs to read eBay again once nothing more is asked for.
const TO_LOOK: Duration = Duration::from_secs(180);

/// One of the listings a seller chose, by what eBay called it then.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Chosen {
    pub id: String,
    pub title: Option<String>,
}

/// One that eBay refused, with its own number for why when it gave one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Refused {
    pub listing_id: String,
    pub error_id: Option<usize>,
}

/// What eBay answered to one request.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Answer {
    pub moved: Vec<String>,
    pub refused: Vec<Refused>,
    /// eBay may have moved these.
    pub unclear: Vec<String>,
    /// eBay took none of the listings, because it was asked too much.
    pub limited: bool,
}

/// How far a confirmed move got (`ListingMove`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Move {
    pub listings: Vec<Chosen>,
    /// Kept before the request and emptied with its answer: whoever finds listings here knows
    /// that nobody heard it.
    pub sent: Vec<String>,
    pub moved: Vec<String>,
    pub refused: Vec<Refused>,
    /// These are not asked for again. The Inventory API showing one settles it.
    pub unclear: Vec<String>,
    pub unclear_requests: u32,
    pub stopped: bool,
    /// Every request is over once eBay is read again. This is the number of that reading.
    pub looks: u32,
}

impl Move {
    pub fn start(listings: Vec<Chosen>) -> Self {
        Self {
            listings,
            sent: Vec::new(),
            moved: Vec::new(),
            refused: Vec::new(),
            unclear: Vec::new(),
            unclear_requests: 0,
            stopped: false,
            looks: 0,
        }
    }

    fn not_asked(&self) -> Vec<&Chosen> {
        let refused = self.refused.iter().map(|one| &one.listing_id);
        let asked = self.sent.iter().chain(&self.moved).chain(&self.unclear);
        let asked: HashSet<&String> = asked.chain(refused).collect();
        let listings = self.listings.iter();
        listings.filter(|one| !asked.contains(&one.id)).collect()
    }

    /// The listings to ask eBay for next, with this long until the check must be over. None
    /// once the move is.
    pub fn next(&self, remaining: Duration) -> Vec<String> {
        if self.stopped || self.unclear_requests >= UNCLEAR || remaining < TO_LOOK {
            return Vec::new();
        }
        let next = self.not_asked().into_iter().take(TOGETHER);
        next.map(|one| one.id.clone()).collect()
    }

    pub fn record(&mut self, answer: Answer) {
        self.sent.clear();
        self.unclear_requests += u32::from(!answer.unclear.is_empty());
        self.moved.extend(answer.moved);
        self.refused.extend(answer.refused);
        self.unclear.extend(answer.unclear);
        self.stopped |= answer.limited;
    }

    /// Ends a request that was sent and never answered: it may have moved its listings.
    pub fn without_request(&mut self) {
        if !self.sent.is_empty() {
            let unclear = mem::take(&mut self.sent);
            self.record(Answer {
                unclear,
                ..Answer::default()
            });
        }
    }

    /// Listings eBay surely did not move: it refused them or was never asked.
    pub fn not_moved(&self) -> HashSet<&str> {
        let refused = self.refused.iter().map(|one| one.listing_id.as_str());
        let left = self.not_asked().into_iter().map(|one| one.id.as_str());
        refused.chain(left).collect()
    }

    /// Listings eBay may have moved that the Inventory API does not show. It can be behind,
    /// so nothing says that one of these did not move.
    pub fn unseen(&self, inside: &HashSet<&str>) -> Vec<String> {
        let asked = self.moved.iter().chain(&self.unclear);
        let unseen = asked.filter(|id| !inside.contains(id.as_str()));
        unseen.cloned().collect()
    }

    /// Counts the unclear listings that the Inventory API has as moved.
    pub fn settle(&mut self, inside: &HashSet<&str>) {
        let unclear = mem::take(&mut self.unclear).into_iter();
        let (shown, open): (Vec<_>, Vec<_>) = unclear.partition(|id| inside.contains(id.as_str()));
        self.moved.extend(shown);
        self.unclear = open;
    }

    /// What the seller is told, who knows listings by their titles (`moveResult`).
    pub fn result(&self) -> Value {
        let mut ended = self.clone();
        ended.without_request();
        let titles = ended.listings.iter();
        let titles: HashMap<&str, &Option<String>> =
            titles.map(|one| (one.id.as_str(), &one.title)).collect();
        let title = |id: &String| titles.get(id.as_str()).copied().cloned().flatten();
        let refused = ended.refused.iter();
        let refused = refused
            .map(|one| json!({ "title": title(&one.listing_id), "errorId": one.error_id }))
            .collect::<Vec<_>>();
        let left = ended.not_asked().into_iter();
        let left = left.map(|one| json!({ "title": one.title }));
        let unclear = ended.unclear.iter().map(|id| json!({ "title": title(id) }));
        json!({
            "moved": ended.moved.len(),
            "refused": refused,
            "left": left.collect::<Vec<_>>(),
            "unclear": unclear.collect::<Vec<_>>(),
        })
    }
}

/// Asks eBay to move up to five listings. A refused request changed nothing. After anything
/// else that does not account for a listing, eBay may have moved that one, so it is unclear.
/// What the same answer says of the others counts.
pub async fn ask(ebay: &Ebay, token: &str, listings: &[String]) -> Answer {
    let requests: Vec<_> = listings
        .iter()
        .map(|id| json!({ "listingId": id }))
        .collect();
    let asked = json!({ "requests": requests }).to_string();
    match ebay.listings(Listings::Move, token, asked).await {
        Some((status, body)) => read(status, &body, listings),
        None => unclear(listings),
    }
}

/// An answer that says nothing of these.
pub fn unclear(listings: &[String]) -> Answer {
    Answer {
        unclear: listings.to_vec(),
        ..Answer::default()
    }
}

fn read(status: u16, body: &Value, listings: &[String]) -> Answer {
    let responses = body.get("responses");
    let rows = match (status, responses) {
        // Asked too much before anything moved.
        (429, _) => {
            return Answer {
                limited: true,
                ..Answer::default()
            };
        }
        (400..=499, None) => {
            let error_id = numbers(body).next();
            let refused = listings.iter().map(|id| Refused {
                listing_id: id.clone(),
                error_id,
            });
            return Answer {
                refused: refused.collect(),
                ..Answer::default()
            };
        }
        (200..=299 | 400..=499, Some(Value::Array(rows))) => rows,
        _ => return unclear(listings),
    };
    // Each listing by its own rows, in the order eBay names them.
    let mut answers: Vec<(String, Vec<&Value>)> = Vec::new();
    for entry in rows {
        let Some(row) = entry.as_object() else {
            continue;
        };
        let listing = match (row.get("listingId"), listings) {
            // One listing was asked about, so one answer without its number is about that one.
            (None, [only]) if rows.len() == 1 => Some(only.clone()),
            (said, _) => said.and_then(|said| identifier(said, 64)),
        };
        let Some(listing) = listing.filter(|id| listings.contains(id)) else {
            continue;
        };
        match answers.iter_mut().find(|(id, _)| *id == listing) {
            Some((_, rows)) => rows.push(entry),
            None => answers.push((listing, vec![entry])),
        }
    }
    let mut answer = Answer::default();
    for (listing_id, rows) in answers {
        // One answered for twice is answered for by neither.
        let [row] = rows[..] else {
            continue;
        };
        match row.as_object().and_then(|row| moved(row, status < 300)) {
            Some(true) => answer.moved.push(listing_id),
            Some(false) => answer.refused.push(Refused {
                listing_id,
                error_id: numbers(row).next(),
            }),
            None => {}
        }
    }
    let open = listings.iter().filter(|id| {
        let refused = || answer.refused.iter().any(|one| one.listing_id == **id);
        !answer.moved.contains(id) && !refused()
    });
    answer.unclear = open.cloned().collect();
    answer
}

/// Whether one listing's part of an answer says that it moved, or that eBay refused it. None
/// where it says neither (`moveOutcome`). eBay gives a listing an offer id only when it moved.
fn moved(row: &Map<String, Value>, succeeded: bool) -> Option<bool> {
    let items = row.get("inventoryItems").and_then(Value::as_array);
    let mut items = items.into_iter().flatten();
    let offered = items.any(|item| {
        let id = item.get("offerId");
        id.is_some_and(|id| identifier(id, 64).is_some())
    });
    let status = row.get("statusCode");
    let within = |least, most| {
        let status = status.and_then(count);
        status.is_some_and(|status| (least..most).contains(&status))
    };
    if offered {
        (within(200, 300) || (status.is_none() && succeeded)).then_some(true)
    } else {
        within(400, 500).then_some(false)
    }
}
