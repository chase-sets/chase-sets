//! The labels of a batch as one PDF to print: `labels` of `postage.ts` with `label-sheets.ts`. They are read
//! from the carrier's files a few at a time, and each is let go once it is on the sheet.

mod document;
mod images;
mod pdf;
mod whole;

use crate::{
    channel_labels::Purchase,
    label_review::Carrier,
    label_slips::{SHEET_PACKAGES, is_printable},
    packages::uuid,
    pick_sources::safe,
    postage::{Batch, Postage},
    ship_to,
};
use chase_sets_api_mounts::{Answer, Body, Failed, File, coerce, rows::unread};
use chase_sets_easypost::{
    EasyPost,
    document::{Document, LARGEST},
};
use chase_sets_event_store::room;
use futures_util::future::try_join_all;
use http::{HeaderName, HeaderValue, StatusCode, header};
use pdf::{Caller, Kind, Missed, Sheet, Size, Waits};
use serde_json::Value;
use tokio::task::spawn_blocking;

/// How much the documents of one sheet may have together.
const MOST_BYTES: usize = 32 * 1024 * 1024;
/// How many are read at once.
const AT_ONCE: usize = 4;
/// How many sheets of each size and mode the largest batch prints as.
const MOST_PARTS: i64 = 5;
pub const UNAVAILABLE: (&str, &str) = (
    "We couldn't put these labels into one file right now. Nothing was bought again.",
    "Try again in a moment, or open each label from the list.",
);
pub const EMPTY: (&str, &str) = (
    "This batch has no bought labels of that size.",
    "Go back to the batch to see its labels.",
);

/// Which labels of a batch a sheet is asked for.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct Asked<'a> {
    attempt: &'a str,
    size: Size,
    is_real: bool,
    /// From 1.
    part: usize,
}

impl<'a> Asked<'a> {
    fn of(body: Option<&'a Value>) -> Option<Self> {
        let fields = body?.as_object()?;
        let part = match fields.get("part") {
            None => 1,
            Some(part) => safe(part).filter(|part| (1..=MOST_PARTS).contains(part))?,
        };
        let known = 3 + usize::from(fields.contains_key("part"));
        let is_real = match fields.get("mode")?.as_str()? {
            "production" => true,
            "test" => false,
            _ => return None,
        };
        (fields.len() == known).then_some(Self {
            attempt: uuid(fields, "attempt")?,
            size: Size::named(fields.get("size")?.as_str()?)?,
            is_real,
            part: usize::try_from(part).ok()?,
        })
    }

    fn name(self) -> String {
        let mode = if self.is_real { "production" } else { "test" };
        let part = match self.part {
            1 => String::new(),
            part => format!("-{part}"),
        };
        format!("labels-{}-{mode}{part}.pdf", self.size.name())
    }
}

/// Why there is no sheet.
enum Stop {
    /// A label could not be had from the carrier, or is an image that is damaged. None is left out.
    Unavailable,
    /// One that is not read here, whole or not. The TypeScript reads more kinds.
    Unread,
    Failed(Failed),
}

/// What a sheet takes while it is made. The most it ever took counts until it is answered.
///
/// Only whoever makes the sheet asks for room, and never beside something of its own that waits as well: one of
/// the two could be next in line while nobody goes on with it.
#[derive(Default)]
struct Taken {
    now: usize,
    most: usize,
}

impl Taken {
    async fn grows(&mut self, bytes: usize) -> Result<(), Stop> {
        self.now += bytes;
        let more = self.now.saturating_sub(self.most);
        self.most += more;
        let made = room::makes(more).await;
        made.map_err(|error| Stop::Failed(error.into()))
    }

    fn shrinks(&mut self, bytes: usize) {
        self.now = self.now.saturating_sub(bytes);
    }
}

/// The documents at these addresses, in this order. There is room for all of them before any is read.
async fn read(easypost: &EasyPost, urls: &[&str], taken: &mut Taken) -> Result<Vec<Vec<u8>>, Stop> {
    let begun = urls.iter().map(|url| easypost.document(url));
    let begun = try_join_all(begun).await.map_err(unread_by)?;
    let most: usize = begun.iter().map(|document| document.most).sum();
    taken.grows(most).await?;
    let mut documents = try_join_all(begun.into_iter().map(Document::read))
        .await
        .map_err(unread_by)?;
    documents.iter_mut().for_each(Vec::shrink_to_fit);
    taken.shrinks(most - documents.iter().map(Vec::len).sum::<usize>());
    Ok(documents)
}

fn unread_by(error: chase_sets_easypost::Error) -> Stop {
    tracing::warn!(error = %error.code(), "A label's document could not be read.");
    Stop::Unavailable
}

/// Every label at these addresses, in this order, as the parts of one file.
async fn sheet(easypost: &EasyPost, size: Size, urls: &[&str]) -> Result<Vec<Vec<u8>>, Stop> {
    let mut taken = Taken::default();
    let waits = Waits(Caller::default());
    let mut sheet = Sheet::new(size, waits.0.clone());
    let mut all = 0;
    for urls in urls.chunks(AT_ONCE) {
        let documents = read(easypost, urls, &mut taken).await?;
        all += documents.iter().map(Vec::len).sum::<usize>();
        if all > MOST_BYTES {
            return Err(Stop::Unavailable);
        }
        for bytes in documents {
            let len = bytes.len();
            let kind = Kind::of(&bytes).ok_or(Stop::Unavailable)?;
            let cost = kind.cost(&bytes);
            taken.grows(cost).await?;
            let before = sheet.takes();
            let drawn = spawn_blocking(move || {
                let drawn = sheet.add(kind, &bytes);
                (sheet, drawn)
            });
            let drawn = drawn.await;
            let (grown, drawn) =
                drawn.map_err(|error| Stop::Failed(Failed(format!("a sheet ended: {error}"))))?;
            if let Err(missed) = drawn {
                tracing::warn!(?kind, ?missed, "A label's document is not put on a sheet.");
                return Err(match missed {
                    Missed::Damaged => Stop::Unavailable,
                    Missed::Unread => Stop::Unread,
                });
            }
            sheet = grown;
            taken.shrinks(len + cost);
            taken.grows(sheet.takes() - before).await?;
        }
    }
    Ok(sheet.finish())
}

fn refused(status: StatusCode, code: &str, (message, action): (&str, &str)) -> Answer {
    ship_to::refused(status, code, message, action)
}

impl Postage<'_> {
    async fn labels(
        &self,
        easypost: &EasyPost,
        batch: &Batch,
        asked: Asked<'_>,
    ) -> Result<Answer, Failed> {
        // The same packages a batch's documents count for this sheet, read the same way.
        let told = self.told(batch, None).await?;
        let told = told["packages"].as_array().ok_or_else(unread)?;
        let purchases = self.purchases(batch).await?;
        let part = told.chunks(SHEET_PACKAGES).nth(asked.part - 1);
        let bought = |package: &Value| -> Option<&Purchase> {
            let purchase = purchases.get(package["recordId"].as_str()?)?;
            let is_on_it =
                is_printable(package, asked.size.name()) && purchase.is_real == asked.is_real;
            is_on_it.then_some(purchase)
        };
        let labels: Vec<&Purchase> = part.unwrap_or_default().iter().filter_map(bought).collect();
        if labels.is_empty() {
            return Ok(refused(StatusCode::NOT_FOUND, "no_labels", EMPTY));
        }
        let unavailable = || {
            let status = StatusCode::SERVICE_UNAVAILABLE;
            refused(status, "labels_unavailable", UNAVAILABLE).retry_after(5)
        };
        let urls = labels.iter().map(|label| {
            let url = label.label["labelDocumentUrl"].as_str();
            url.filter(|url| !url.is_empty())
        });
        let Some(urls) = urls.collect::<Option<Vec<&str>>>() else {
            return Ok(unavailable());
        };
        let parts = match sheet(easypost, asked.size, &urls).await {
            Ok(parts) => parts,
            Err(Stop::Unavailable) => return Ok(unavailable()),
            // Nothing was stored or bought, so whoever reads it may answer.
            Err(Stop::Unread) => return Ok(Answer::relayed()),
            Err(Stop::Failed(failed)) => return Err(failed),
        };
        let mut answer = Answer::file(File::in_parts("application/pdf", parts));
        let name = format!("inline; filename=\"{}\"", asked.name());
        let name = HeaderValue::try_from(name).map_err(|error| Failed(error.to_string()))?;
        answer.headers.extend([
            (header::CONTENT_DISPOSITION, name),
            (
                HeaderName::from_static("x-label-count"),
                HeaderValue::from(urls.len()),
            ),
        ]);
        Ok(answer)
    }
}

/// Answers for a seller who may. Without an account at the carrier there is no `postage` here.
pub async fn make(
    postage: Option<(&Postage<'_>, Carrier<'_>)>,
    body: Body,
) -> Result<Answer, Failed> {
    let body = match body.read().await {
        Ok(body) => coerce::parse(&body),
        Err(refused) => return Ok(refused),
    };
    let Some((postage, carrier)) = postage else {
        return Ok(Answer::relayed());
    };
    let Some(asked) = Asked::of(body.as_ref()) else {
        let (status, code) = (StatusCode::BAD_REQUEST, "validation_failed");
        return Ok(Answer::refused(status, code, None));
    };
    match postage.batch(asked.attempt).await? {
        Some(batch) => postage.labels(carrier.easypost, &batch, asked).await,
        None => Ok(Answer::refused(StatusCode::NOT_FOUND, "not_found", None)),
    }
}

/// What reading documents at once may take before any is on a sheet.
const _: () = assert!(AT_ONCE * LARGEST < MOST_BYTES);

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_easypost::Mode;
    use chase_sets_event_store::room::{Room, Sizes};
    use serde_json::json;
    use std::{
        io::{Read, Write},
        net::TcpListener,
        thread,
        time::Duration,
    };
    use tokio::time::{sleep, timeout};

    const MIB: usize = 1024 * 1024;

    fn ms(many: u64) -> Duration {
        Duration::from_millis(many)
    }

    /// Where EasyPost keeps a photo under each number. Each waits so long before it says how long it is, and then
    /// so long before the rest.
    fn kept(waits: &'static [[u64; 2]], length: usize) -> EasyPost {
        let mut photo = vec![0x55; length];
        let head = [
            0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0, 6, 0, 4, 3, 1, 17, 0, 0xff, 0xda, 0, 8, 1, 1, 0,
            0, 63, 0,
        ];
        photo[..head.len()].copy_from_slice(&head);
        photo[length - 2..].copy_from_slice(&[0xff, 0xd9]);
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        thread::spawn(move || {
            for stream in listener.incoming() {
                let (mut stream, photo) = (stream.unwrap(), photo.clone());
                thread::spawn(move || {
                    let mut asked = [0; 1024];
                    let read = stream.read(&mut asked).unwrap();
                    let asked = String::from_utf8_lossy(&asked[..read]);
                    let number = asked[5..].split(' ').next().unwrap();
                    let [head, rest] = waits[number.parse::<usize>().unwrap()];
                    thread::sleep(ms(head));
                    let said =
                        format!("HTTP/1.1 200 OK\r\ncontent-length: {}\r\n\r\n", photo.len());
                    let _ = stream.write_all(said.as_bytes());
                    thread::sleep(ms(rest));
                    let _ = stream.write_all(&photo);
                });
            }
        });
        EasyPost::new("EZTK", Some(&base), Mode::Test).unwrap()
    }

    /// A label that waits for room keeps no other from being read or drawn, or the request would never end.
    #[tokio::test]
    async fn a_sheet_that_waits_for_room_goes_on_once_there_is_some() {
        let easypost = kept(&[[0, 300], [200, 0], [400, 0]], MIB);
        let urls: Vec<String> = (0..3)
            .map(|number| format!("https://easypost-files.s3.amazonaws.com/{number}"))
            .collect();
        let urls: Vec<&str> = urls.iter().map(String::as_str).collect();
        let sizes = Sizes {
            small: 0,
            small_each: 0,
            first: 0,
            kept: 0,
            large: 32 * MIB,
            most: 16 * MIB,
            later: 0,
            files: 0,
        };
        let room = Room::new(sizes, ms(20_000));
        let made = room.write(sheet(&easypost, Size::Parcel, &urls));
        let other = async {
            let holds = async {
                sleep(ms(100)).await;
                room::makes(20 * MIB).await.unwrap();
                sleep(ms(700)).await;
            };
            drop(room.write(holds).await);
        };
        let both = async { tokio::join!(made, other) };
        let ((made, _), ()) = timeout(ms(5_000), both).await.expect("it hangs");
        assert!(made.is_ok());
    }

    #[test]
    fn a_sheet_is_asked_for_by_its_batch_size_mode_and_part() {
        let attempt = "0a1b2c3d-0a1b-0a1b-0a1b-0a1b2c3d4e5f";
        let right = json!({ "attempt": attempt, "size": "4x6", "mode": "production" });
        let asked = Asked::of(Some(&right)).unwrap();
        assert_eq!((asked.attempt, asked.part), (attempt, 1));
        assert_eq!(asked.name(), "labels-4x6-production.pdf");
        let with = |name: &str, value: Value| {
            let mut asked = right.clone();
            asked[name] = value;
            asked
        };
        let more = json!({ "attempt": attempt, "size": "7x3", "mode": "test", "part": 5 });
        let name = Asked::of(Some(&more)).unwrap().name();
        assert_eq!(name, "labels-7x3-test-5.pdf");
        for wrong in [
            with("attempt", "one".into()),
            with("size", "8x11".into()),
            with("size", Value::Null),
            with("mode", "live".into()),
            with("part", 0.into()),
            with("part", 6.into()),
            with("part", 1.5.into()),
            with("part", "1".into()),
            with("part", Value::Null),
            with("more", 1.into()),
            json!({ "attempt": attempt, "size": "4x6", "part": 1 }),
            json!([]),
        ] {
            assert_eq!(Asked::of(Some(&wrong)), None, "{wrong}");
        }
        assert_eq!(Asked::of(None), None);
    }
}
