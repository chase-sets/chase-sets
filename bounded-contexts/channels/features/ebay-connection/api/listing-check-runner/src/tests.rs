use crate::{Keep, Refusal, matching::Scan, offers::Checkpoint, sha256};
use chase_sets_channels_ebay::{Ebay, Environment};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};

mod conditions;
mod described;
mod inventory;
#[cfg(feature = "native-postgres")]
mod job;
mod judging;
mod links;
mod moving;
mod origins;
mod outside;
mod pages;

const IDS_TS: &str = include_str!("../../../../../../../contracts/catalog-seed/ids.ts");
const DISCOVERY_TS: &str = include_str!("../../legacy-discovery.ts");
const MOVE_TS: &str = include_str!("../../../domain/listing-move.ts");
const SENDING_TS: &str = include_str!("../../../../ebay-publication/api/new-listings.ts");
const PROVIDER_TS: &str = include_str!("../../../../ebay-publication/api/provider.ts");

/// The incumbent's rules this crate has its own copy of, each with the digest of its text
/// without line breaks and indentation. One that changes has to be read again, and its
/// change made here.
const RULES: [(&str, &str, &str); 12] = [
    (
        "condition.ts",
        include_str!("../../../domain/condition.ts"),
        "3609d09f7293eb0af612b162258d440ad33cff716cedcc7488a44c9773a08679",
    ),
    (
        "listing-matches.ts",
        include_str!("../../../domain/listing-matches.ts"),
        "acd3532ae438436014d8bf9838287af95cb1780db5675bb0ff5701927aa5a9b6",
    ),
    (
        "offer-details.ts",
        include_str!("../../../domain/offer-details.ts"),
        "8532855f96d2e9c99a0f45066bdeb35c5a720386cb5194902d077414b45de909",
    ),
    (
        "legacy-listings.ts",
        include_str!("../../../domain/legacy-listings.ts"),
        "03acaa42c63b0624b1c61c50ef21755d3a0a00a913529886b306f0cfe11d4b3c",
    ),
    (
        "listing-move.ts",
        MOVE_TS,
        "6331721efbc9cbc0274e7d2d4485e9e15467f521236fb3954b92669c677e922d",
    ),
    (
        "legacy-discovery.ts",
        DISCOVERY_TS,
        "efaf9aa910d1dabd508c591795158fd0a7350bb4b3bbdcedbd80e1224cea9c03",
    ),
    (
        "listing-discovery.ts",
        include_str!("../../listing-discovery.ts"),
        "98c9af2aa1e0ed92252fd1ea57646ae895c00eab0fe0a39eb9d8d6cf9465a0b9",
    ),
    (
        "provider-answers.ts",
        include_str!("../../provider-answers.ts"),
        "b7626f099a6deeaec88521aa50d3e9397434e848a3d54aa4e208ff3ba289be29",
    ),
    (
        "new-listing.ts",
        include_str!("../../../../ebay-publication/domain/new-listing.ts"),
        "c8a8b1bea9fe1aeae1f571fb4c698783163268db42927e04e05d91a86df5d0ea",
    ),
    (
        "stated-condition.ts",
        include_str!("../../../../publication-port/domain/stated-condition.ts"),
        "f01aa75d893e45ed45bb83a3a2faf0763107b03ded736966d568c4f99cbfdf57",
    ),
    (
        "new-listings.ts",
        SENDING_TS,
        "2ba246865ecadc81be5832c4aa3d8af9990aa3acdfae5e5384fe98234b7eb31f",
    ),
    (
        "api/listing-matches.ts",
        include_str!("../../listing-matches.ts"),
        "f8167f399964394bbd56233afc8dbdd73ffa6ccacecac0222c59603af682d623",
    ),
];

#[test]
fn the_rules_are_the_incumbents() {
    let changed: Vec<_> = RULES
        .iter()
        .map(|(name, source, digest)| (name, sha256(&flat(source)), digest))
        .filter(|(_, now, digest)| now != *digest)
        .collect();
    assert_eq!(changed, []);
}

/// The requests that make a listing, from the first of them to the end of their file.
#[test]
fn the_requests_that_make_a_listing_are_the_incumbents() {
    let from = PROVIDER_TS
        .find("/** Every offer eBay has for a SKU")
        .unwrap();
    assert_eq!(
        sha256(&flat(&PROVIDER_TS[from..])),
        "9a36e80eb07526b98f83e4450f8a76b7f16edb505a2e8ae60dbe71e7c3a13f73"
    );
}

fn flat(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// One request that eBay's stand-in was sent.
struct Asked {
    /// `GET /path?query`
    line: String,
    head: String,
    body: String,
}

impl Asked {
    fn json(&self) -> Value {
        serde_json::from_str(&self.body).unwrap()
    }
}

/// What a request is answered with. None hangs up instead.
type Reply = Option<(u16, String)>;

fn ok(body: &Value) -> Reply {
    Some((200, body.to_string()))
}

/// Answers in turn, and no more requests than that.
fn replies(replies: Vec<(u16, Value)>) -> impl FnMut(&Asked) -> Reply {
    let mut replies = replies.into_iter();
    move |asked| {
        let (status, body) = replies.next().unwrap_or_else(|| panic!("{}", asked.line));
        Some((status, body.to_string()))
    }
}

/// What `work` comes to with a stand-in for eBay, and every request that was sent.
async fn asking<T>(
    answer: impl FnMut(&Asked) -> Reply,
    work: impl AsyncFnOnce(&Ebay) -> T,
) -> (T, Vec<Asked>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let ebay = Ebay::read(Environment::Sandbox, Some("i"), Some("s"), Some("r"), false);
    let ebay = ebay.unwrap().unwrap().at(&base).unwrap();
    let mut requests = Vec::new();
    let came = tokio::select! {
        came = work(&ebay) => came,
        () = serve(&listener, answer, &mut requests) => unreachable!("it always listens"),
    };
    (came, requests)
}

async fn serve(
    listener: &TcpListener,
    mut answer: impl FnMut(&Asked) -> Reply,
    requests: &mut Vec<Asked>,
) {
    loop {
        let (mut stream, _) = listener.accept().await.unwrap();
        // One whose reader gave up has nothing to answer.
        let Some(asked) = request(&mut stream).await else {
            continue;
        };
        let reply = answer(&asked);
        requests.push(asked);
        if let Some((status, body)) = reply {
            let length = body.len();
            let head = format!(
                "HTTP/1.1 {status} A\r\nConnection: close\r\nContent-Length: {length}\r\n\r\n"
            );
            let _ = stream.write_all((head + &body).as_bytes()).await;
        }
        let _ = stream.shutdown().await;
    }
}

async fn request(stream: &mut TcpStream) -> Option<Asked> {
    let mut read = Vec::new();
    loop {
        if stream.read_buf(&mut read).await.ok()? == 0 {
            return None;
        }
        let text = String::from_utf8_lossy(&read);
        let Some((head, body)) = text.split_once("\r\n\r\n") else {
            continue;
        };
        let length = head
            .lines()
            .find_map(|line| line.strip_prefix("content-length: "));
        if length.map_or(0, |length| length.parse().unwrap()) == body.len() {
            let line = head.lines().next()?.strip_suffix(" HTTP/1.1")?;
            return Some(Asked {
                line: line.to_owned(),
                head: head.to_owned(),
                body: body.to_owned(),
            });
        }
    }
}

/// Keeps what a check saves, and counts down the calls it reserved.
#[derive(Default)]
struct Kept {
    saved: Vec<Checkpoint>,
    /// None for as many as it needs.
    calls: Option<usize>,
    /// What saving is refused with.
    refuses: Option<Refusal>,
}

impl Keep for Kept {
    async fn save(&mut self, so_far: &Checkpoint) -> Result<(), Refusal> {
        self.saved.push(so_far.clone());
        self.refuses.map_or(Ok(()), Err)
    }

    async fn spend(&mut self) -> Result<bool, Refusal> {
        let Some(calls) = &mut self.calls else {
            return Ok(true);
        };
        let left = *calls > 0;
        *calls = calls.saturating_sub(1);
        Ok(left)
    }
}

/// What was kept, as the next attempt reads it.
fn again(kept: &Checkpoint) -> Checkpoint {
    serde_json::from_str(&serde_json::to_string(kept).unwrap()).unwrap()
}

/// `value` with the members of `changes`.
fn with(mut value: Value, changes: &Value) -> Value {
    let fields = value.as_object_mut().unwrap();
    for (name, change) in changes.as_object().unwrap() {
        fields.insert(name.clone(), change.clone());
    }
    value
}

/// `value` without a member.
fn without(mut value: Value, name: &str) -> Value {
    value.as_object_mut().unwrap().remove(name).unwrap();
    value
}

/// A check that found nothing.
fn nothing_found() -> Scan {
    Scan {
        connection_id: "conn".into(),
        binding_id: "seller".into(),
        setup_generation: 1,
        held_items: Vec::new(),
        held_products: Vec::new(),
        unidentified: false,
        assigned: Vec::new(),
        dismissed: Vec::new(),
        proof: String::new(),
        legacy: Some("complete".into()),
        adopted: Vec::new(),
    }
}

/// A card listed through the Inventory API: its item, and its offer.
fn listed() -> [Value; 2] {
    let item = json!({
        "sku": "a /+#",
        "product": { "epid": "567", "title": "Dragonite" },
        "condition": "LIKE_NEW",
    });
    let offer = json!({
        "sku": "a /+#",
        "offerId": "900",
        "listing": { "listingId": "123", "listingStatus": "ACTIVE" },
        "status": "PUBLISHED",
        "availableQuantity": 1,
        "pricingSummary": { "price": { "currency": "USD", "value": "15.00" } },
        "format": "FIXED_PRICE",
        "marketplaceId": "EBAY_US",
        "merchantLocationKey": "store",
    });
    [item, offer]
}
