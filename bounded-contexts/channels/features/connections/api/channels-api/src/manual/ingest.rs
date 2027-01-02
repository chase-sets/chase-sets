//! Takes a file of one of the seller's lists: `ingest`.

use super::{
    INVALID, LARGE, Stop, authorized, instant, required,
    sheet::{Sheet, Surface, Why, inspected},
    snapshot::{self, Taken, pinned},
};
use crate::configuration::Which;
use bytes::Bytes;
use chase_sets_api_mounts::{
    Answer, Body, Failed, Query,
    form::{Entry, Form},
    text_of,
};
use chase_sets_event_store::{
    Pool, now,
    room::{self, Most, changes_only_databases},
};
use chase_sets_projection_runner::js;
use http::{HeaderMap, header};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

/// How large a body this host takes. A larger one is left to the TypeScript API, which takes at most this
/// much of any list.
pub const LARGEST: Most = Most {
    usual: 8 << 20,
    ever: 34 << 20,
};

/// How large a file of a list may be, and a form with it.
const fn most_of(surface: Surface) -> [usize; 2] {
    match surface {
        Surface::Live => [16 << 20, 18 << 20],
        Surface::Staged => [32 << 20, 34 << 20],
    }
}

const NAME: &str = "x-channel-export-file-name";
const CAPTURED: &str = "x-channel-export-captured-at";

/// `readUpload`: a file and its name.
fn uploaded(headers: &HeaderMap, body: &Bytes, surface: Surface) -> Result<(String, Bytes), Stop> {
    let kind = text_of(headers, header::CONTENT_TYPE.as_str()).unwrap_or_default();
    let is_form = kind.to_lowercase().starts_with("multipart/form-data");
    let [file_most, form_most] = most_of(surface);
    let most = if is_form { form_most } else { file_most };
    if body.len() > most {
        return Err(LARGE);
    }
    if !is_form {
        let name = text_of(headers, NAME);
        return Ok((required(name.as_deref())?.to_owned(), body.clone()));
    }
    let form = Form::read(&kind, body);
    let form = form.ok_or_else(|| Failed("a form cannot be read".into()))?;
    if form.names().any(|name| name != "export") || form.names().count() != 1 {
        return Err(INVALID);
    }
    match form.get("export") {
        Some(Entry::File(file)) if file.bytes.len() <= file_most => {
            Ok((file.name.to_owned(), body.slice_ref(file.bytes)))
        }
        _ => Err(LARGE),
    }
}

/// The text of a file.
fn text_in(file: &Bytes) -> Result<&str, Stop> {
    let file = file.strip_prefix(b"\xef\xbb\xbf").unwrap_or(file);
    std::str::from_utf8(file).map_err(|_| INVALID)
}

/// Work on a whole file, beside the requests of others.
async fn apart<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Result<T, Failed> {
    let done = tokio::task::spawn_blocking(work).await;
    done.map_err(|_| Failed("a file could not be worked on".into()))
}

/// `POST /{connectionId}/manual-sync/ingest`
pub async fn ingest(
    db: &Pool,
    which: Which<'_>,
    query: &Query,
    headers: &HeaderMap,
    body: Body,
) -> Result<Answer, Failed> {
    let Some(surface) = Surface::of(query.get("surface")) else {
        return INVALID.answer();
    };
    changes_only_databases();
    let body = match body.read_up_to(LARGEST.here()).await {
        Ok(body) => body,
        Err(refused) => return Ok(refused),
    };
    match taken(db, which, surface, headers, body).await {
        Ok(told) => Ok(Answer::ok(told)),
        Err(stop) => stop.answer(),
    }
}

async fn taken(
    db: &Pool,
    which: Which<'_>,
    surface: Surface,
    headers: &HeaderMap,
    body: Bytes,
) -> Result<Value, Stop> {
    let (name, file) = uploaded(headers, &body, surface)?;
    authorized(db, which).await?;
    let looked = file.clone();
    let looked = apart(move || {
        let (rows, head) = inspected(text_in(&looked)?)?;
        let head = Sha256::digest(head);
        let head: String = head.iter().map(|byte| format!("{byte:02x}")).collect();
        Ok::<_, Stop>((rows, head))
    });
    let (rows, head) = looked.await??;
    if surface == Surface::Live && !(1..=256).contains(&js::length(&name)) {
        return Err(INVALID);
    }
    let at = now();
    let probe = json!({
        "fileName": name,
        "byteSize": file.len(),
        "logicalRows": rows,
        "headerSha256": head,
        "observedAt": at,
    });
    let said = text_of(headers, CAPTURED);
    let captured = said.as_deref().unwrap_or(&at);
    instant(captured)?;
    room::makes(Sheet::needs(rows)).await?;
    let pin = match surface {
        Surface::Live => None,
        Surface::Staged => pinned(&mut db.session().await?, which.id, false).await?,
    };
    let read = file.clone();
    let read = apart(move || Ok::<_, Stop>(Sheet::read(text_in(&read)?, surface, pin.as_ref())));
    let outcome = match read.await?? {
        Ok(sheet) => {
            // The list, and the driver's copy of it.
            room::makes(2 * sheet.customs).await?;
            let read = file.clone();
            let read = apart(move || {
                let customs = match surface {
                    Surface::Live => Some(sheet.customs(text_in(&read)?)),
                    Surface::Staged => None,
                };
                Ok::<_, Stop>((sheet, customs))
            });
            let (sheet, customs) = read.await??;
            let taken = Taken {
                connection: which.id,
                surface,
                file: text_in(&file)?,
                sheet: &sheet,
                customs: customs.as_deref(),
                at: &at,
                captured,
                // A header that says nothing is no time, and does not come here.
                said_by: if said.is_some() {
                    "operator-declared"
                } else {
                    "ingest"
                },
            };
            snapshot::store(db, &taken).await?
        }
        Err(Why::Refused(reason)) => json!({ "kind": "refused", "reason": reason }),
        Err(Why::Unusual) => return Err(Stop::Left),
    };
    Ok(json!({ "surface": surface.name(), "probe": probe, "outcome": outcome }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use http::{HeaderName, HeaderValue};

    fn headers(said: &[(&'static str, &'static str)]) -> HeaderMap {
        let said = said.iter().map(|(name, value)| {
            let name = HeaderName::from_static(name);
            (name, HeaderValue::from_static(value))
        });
        said.collect()
    }

    fn form(parts: &str) -> Result<(String, Bytes), Stop> {
        let headers = headers(&[("content-type", "Multipart/Form-Data; boundary=x")]);
        uploaded(
            &headers,
            &Bytes::from(format!("{parts}--x--\r\n")),
            Surface::Live,
        )
    }

    fn part(name: &str, rest: &str) -> String {
        format!("--x\r\nContent-Disposition: form-data; name=\"{name}\"{rest}\r\n\r\na,b\r\n")
    }

    #[test]
    fn a_file_comes_as_it_is_with_its_name_beside_it() {
        let body = Bytes::from_static(b"a,b");
        let told = uploaded(&headers(&[(NAME, "list.csv")]), &body, Surface::Live).unwrap();
        assert_eq!(told, ("list.csv".to_owned(), body.clone()));
        assert_eq!(uploaded(&headers(&[]), &body, Surface::Live), Err(INVALID));
        assert_eq!(
            uploaded(&headers(&[(NAME, "")]), &body, Surface::Live),
            Err(INVALID)
        );
    }

    #[test]
    fn a_form_holds_the_file_and_nothing_else() {
        let file = r#"; filename="list.csv""#;
        let right = ("list.csv".to_owned(), Bytes::from_static(b"a,b"));
        assert_eq!(form(&part("export", file)), Ok(right));
        assert_eq!(form(&part("export", "")), Err(LARGE));
        for parts in [
            part("other", file),
            part("export", file) + &part("export", file),
            part("export", file) + &part("other", ""),
        ] {
            assert_eq!(form(&parts), Err(INVALID));
        }
        assert_eq!(form(""), Err(INVALID));
        let headers = headers(&[("content-type", "multipart/form-data; boundary=x")]);
        let none = uploaded(&headers, &Bytes::from_static(b"a"), Surface::Live);
        assert!(matches!(none, Err(Stop::Failed(_))));
    }

    #[test]
    fn a_file_is_utf_8_with_or_without_its_mark() {
        let read = |bytes: &'static [u8]| text_in(&Bytes::from_static(bytes)).map(str::to_owned);
        assert_eq!(read(b"\xef\xbb\xbfa"), Ok("a".into()));
        assert_eq!(read(b"\xef\xbb\xbf\xef\xbb\xbfa"), Ok("\u{feff}a".into()));
        assert_eq!(read(b"a\xff"), Err(INVALID));
        assert_eq!(read(b"a\xc3"), Err(INVALID));
    }
}
