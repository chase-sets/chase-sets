//! A file as a response. What its caller has not taken counts towards the memory of all answers, and
//! each chunk behind the first is made in room of its own.

use crate::errors;
use chase_sets_api_mounts::{Answer, File, Rest};
use chase_sets_event_store::room::{Held, Kept, Room};
use corten::{
    Media,
    http::{Bytes, HeaderValue, IntoResponse, Response, header},
};
use futures_util::{Stream, stream};
use std::iter;

/// What making a chunk takes, with its rows and what is made of them. Measured for the largest one, a
/// page of Inventory's export.
const MAKING: usize = 4 * 1024 * 1024;

/// A file that its caller saves or shows, with the status and the headers of its answer. `held` is what the
/// answer took so far.
pub fn response(answer: Answer, file: File, held: Held, room: Room) -> Response {
    let File {
        media,
        name,
        first,
        more,
        rest,
        held: holds,
    } = file;
    let name = name.map(|name| HeaderValue::try_from(format!("attachment; filename=\"{name}\"")));
    let Ok(name) = name.transpose() else {
        return errors::internal();
    };
    let more_of = more.iter().map(Bytes::len).sum::<usize>();
    let kept = held.keep(first.len() + more_of + holds);
    let media = match rest {
        None if !more.is_empty() => Media::stream(media, parts(first, more, kept)),
        None => Media::new(media, counted(first, kept)),
        // The rest holds something of its own, so the room is given back with it.
        Some(rest) if holds > 0 => Media::stream(media, chunks(first, rest, room, Some(kept))),
        Some(rest) => Media::stream(media, chunks(counted(first, kept), rest, room, None)),
    };
    let mut response = media.into_response();
    *response.status_mut() = answer.status;
    let headers = response.headers_mut();
    headers.extend(name.map(|name| (header::CONTENT_DISPOSITION, name)));
    for (name, value) in answer.headers {
        headers.append(name, value);
    }
    response
}

/// Bytes that hold their room until the last of them has been taken.
fn counted(bytes: Bytes, kept: Kept) -> Bytes {
    struct Chunk(
        Bytes,
        #[expect(dead_code, reason = "held for its drop")] Kept,
    );
    impl AsRef<[u8]> for Chunk {
        fn as_ref(&self) -> &[u8] {
            &self.0
        }
    }
    Bytes::from_owner(Chunk(bytes, kept))
}

/// The parts of a file that is there. They hold their room until the last of them is on its way.
fn parts(
    first: Bytes,
    more: Vec<Bytes>,
    kept: Kept,
) -> impl Stream<Item = Result<Bytes, String>> + Send + 'static {
    let parts = iter::once(first).chain(more);
    // An empty one would say that the body ends.
    let parts = parts.filter(|part| !part.is_empty()).collect::<Vec<_>>();
    stream::unfold((parts.into_iter(), kept), async |(mut parts, kept)| {
        let part = parts.next()?;
        Some((Ok(part), (parts, kept)))
    })
}

/// The chunks of a file, each made once the one before is on its way. Corten logs one that fails and
/// ends the connection there, so nobody takes a part of a file for all of it.
fn chunks(
    first: Bytes,
    rest: Rest,
    room: Room,
    kept: Option<Kept>,
) -> impl Stream<Item = Result<Bytes, String>> + Send + 'static {
    let from = Some((first, Some(rest), room, kept));
    stream::unfold(from, async |left| {
        let (mut chunk, mut rest, room, kept) = left?;
        // An empty chunk would say that the body ends.
        while chunk.is_empty() {
            let making = rest.take()?;
            let Some((made, part)) = room.part(MAKING, || making.next()).await else {
                return Some((Err("no room for the next part of a file".into()), None));
            };
            match made {
                Ok((next, left)) => {
                    let part = part.keep(next.len());
                    (chunk, rest) = (counted(next, part), left);
                }
                Err(failed) => return Some((Err(failed.to_string()), None)),
            }
        }
        let next = rest.map(|rest| (Bytes::new(), Some(rest), room, kept));
        Some((Ok(chunk), next))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_api_mounts::Failed;
    use chase_sets_event_store::room::{SIZES, makes};
    use http_body::Body as _;
    use std::{future::poll_fn, pin::pin, time::Duration};

    const WAIT: Duration = Duration::from_millis(50);

    async fn sent(file: File, room: &Room) -> Response {
        let (_, held) = room.read(|| async {}, || true).await.unwrap();
        response(Answer::ok(1.into()), file, held, room.clone())
    }

    /// None for a body that failed before its end.
    async fn read(response: Response) -> Option<Vec<u8>> {
        let mut body = pin!(response.into_body());
        let mut all = Vec::new();
        while let Some(frame) = poll_fn(|cx| body.as_mut().poll_frame(cx)).await {
            all.extend(frame.ok()?.into_data().unwrap_or_default());
        }
        Some(all)
    }

    #[tokio::test]
    async fn a_file_has_a_name_or_is_not_sent() {
        let room = Room::new(SIZES, WAIT);
        for (name, status) in [("a b.csv", 200), ("a\nb.csv", 500)] {
            let file = File::whole("text/csv", name, "a");
            assert_eq!(sent(file, &room).await.status(), status, "{name:?}");
        }
    }

    #[tokio::test]
    async fn a_file_that_is_shown_has_no_name() {
        let room = Room::new(SIZES, WAIT);
        let shown = sent(File::shown("image/png", "a"), &room).await;
        assert!(!shown.headers().contains_key(header::CONTENT_DISPOSITION));
        assert_eq!(shown.headers()[header::CONTENT_TYPE], "image/png");
        assert_eq!(read(shown).await.as_deref(), Some(&b"a"[..]));
    }

    #[tokio::test]
    async fn a_file_in_parts_holds_the_room_of_all_of_them() {
        let room = Room::new(SIZES, WAIT);
        // As much as one request may hold.
        let parts = || [vec![b'a'; SIZES.most - 1], Vec::new(), b"b".to_vec()];
        // Whoever makes a file counts it, as it is made.
        let makes_it = || async { makes(SIZES.most).await.is_ok() };
        let (is_made, held) = room.read(makes_it, || true).await.unwrap();
        assert!(is_made);
        let file = File::in_parts("application/pdf", parts());
        let whole = response(Answer::ok(1.into()), file, held, room.clone());
        // There is room for one so large, and not for two.
        let other = async || {
            room.write(async { makes(SIZES.most).await.is_ok() })
                .await
                .0
        };
        assert!(!other().await);
        assert_eq!(read(whole).await, Some(parts().concat()));
        assert!(other().await);
        let none = sent(File::in_parts("application/pdf", []), &room).await;
        assert_eq!(read(none).await.as_deref(), Some(&b""[..]));
    }

    #[tokio::test]
    async fn a_chunk_without_room_ends_the_file() {
        async fn letters(at: u8) -> Result<(Bytes, Option<u8>), Failed> {
            Ok((vec![at].into(), (at < b'c').then_some(at + 1)))
        }
        for holds in [0, 100_000] {
            let room = Room::new(SIZES, WAIT);
            let file = async || {
                let file = File::in_chunks("text/csv", "a.csv", b'a', letters).await;
                sent(file.unwrap().holding(holds), &room).await
            };
            assert_eq!(read(file().await).await.as_deref(), Some(&b"abc"[..]));
            let mut others = Vec::new();
            while let Some((_, other)) = room.part(MAKING, async || {}).await {
                others.push(other);
            }
            assert!(read(file().await).await.is_none());
            drop(others);
            assert_eq!(read(file().await).await.as_deref(), Some(&b"abc"[..]));
        }
    }
}
