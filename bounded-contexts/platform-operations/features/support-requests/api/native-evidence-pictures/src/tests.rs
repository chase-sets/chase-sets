use super::*;
use std::{collections::BTreeMap, path::Path};

/// A file the TypeScript's own test reads.
fn fixture(name: &str) -> Vec<u8> {
    let folder = Path::new(env!("CARGO_MANIFEST_DIR")).join("../__fixtures__/evidence");
    std::fs::read(folder.join(name)).unwrap()
}

fn code(body: &[u8], kind: &str) -> &'static str {
    looked_at(body, kind).map_or_else(Refusal::code, |_| "-")
}

#[test]
fn the_five_pictures_are_the_ones_the_incumbent_is_certified_with() {
    let goldens = include_str!("../../evidence-canonicalization.goldens.json");
    let goldens: Value = serde_json::from_str(goldens).unwrap();
    let certified = goldens["fingerprints"].as_array().unwrap();
    let certified = certified.iter().find(|one| one["fingerprint"] == encoder());
    let outputs = certified.unwrap()["outputs"].as_array().unwrap();
    let fixtures = goldens["fixtures"].as_array().unwrap();
    assert_eq!((outputs.len(), fixtures.len()), (5, 5));
    for (at, (one, file)) in CERTIFIED.iter().zip(FILES).enumerate() {
        assert_eq!(one.body, fixture(file), "{file}");
        assert_eq!(
            fixtures[at],
            json!({ "file": file, "declaredContentType": one.kind.name(), "sha256": sha256(one.body) })
        );
        assert_eq!(
            outputs[at],
            json!({
                "file": file,
                "contentType": one.kind.name(),
                "sha256": one.sha256,
                "byteSize": one.length,
            })
        );
        assert_eq!(looked_at(one.body, one.kind.name()), Ok(one.kind));
    }
}

#[test]
fn a_picture_is_refused_for_the_first_thing_that_is_wrong_with_it() {
    let png = fixture("palette-transparency.png");
    let photo = fixture("photo-orientation-6-p3-xmp.jpg");
    let webp = fixture("photo-alpha-orientation-6-p3-xmp.webp");
    for (body, kind, said) in [
        (&png[..], " IMAGE/PNG ", "-"),
        (&png, "image/gif", "unsupported-content-type"),
        (&[], "image/gif", "unsupported-content-type"),
        (&[], "image/png", "empty"),
        (&vec![0; MOST + 1], "image/png", "encoded-too-large"),
        (&vec![0; MOST], "image/png", "signature-mismatch"),
        (&png, "image/jpeg", "signature-mismatch"),
        (&photo, "image/webp", "signature-mismatch"),
        (&webp, "image/png", "signature-mismatch"),
        (&fixture("animated.webp"), "image/webp", "animated"),
        (&fixture("animated.png"), "image/png", "animated"),
        (&fixture("multi-image-mpf.jpg"), "image/jpeg", "animated"),
        (
            &fixture("single-image-mpf-big-endian.jpg"),
            "image/jpeg",
            "-",
        ),
        (&photo[..40], "image/jpeg", "undecodable"),
    ] {
        assert_eq!(code(body, kind), said, "{kind} {}", body.len());
    }
}

#[test]
fn what_else_is_in_a_file_is_told_as_the_incumbent_tells_it() {
    // Files with up to three bytes changed, where they say what is in them. The digest is of what the
    // TypeScript's own code says of each.
    let mut state = 7_u32;
    let mut next = |below: usize| {
        state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        (state >> 8) as usize % below
    };
    const BYTES: [u8; 16] = [
        0, 1, 2, 3, 4, 5, 7, 16, 42, 66, 0xc0, 0xc4, 0xd8, 0xda, 0xe2, 0xff,
    ];
    const KINDS: [u32; 8] = [
        0,
        0x01_0001,
        0x01_0005,
        0x01_0006,
        0x03_0000,
        0x05_0000,
        0x0805_0000,
        0,
    ];
    let adobe = "http://ns.adobe.com/xap/1.0/\0";
    let iso = "urn:iso:std:iso:ts:21496:-1\0";
    let notes = [
        None,
        Some((
            0xe1,
            format!(
                "{adobe}<x xmlns:a=\"http://ns.apple.com/HDRGainMap/1.0/\" a:HDRGainMapVersion=\"1\"/>"
            ),
        )),
        Some((
            0xe1,
            format!(
                "{adobe}<x xmlns:g=\"http://ns.adobe.com/hdr-gain-map/1.0/\" g:GainMapMax=\"1\"/>"
            ),
        )),
        Some((
            0xe1,
            format!("{adobe}<x xmlns:g=\"http://ns.adobe.com/hdr-gain-map/1.0/\"/>"),
        )),
        Some((0xe2, format!("{iso}0000"))),
        Some((0xe2, format!("{iso}00001"))),
    ];
    let files = [
        ("multi-image-mpf.jpg", Kind::Jpeg),
        ("multi-image-mpf.jpg", Kind::Jpeg),
        ("single-image-mpf-big-endian.jpg", Kind::Jpeg),
        ("multi-image-mpf.jpg", Kind::Jpeg),
        ("animated.png", Kind::Png),
        ("animated.webp", Kind::Webp),
        ("photo-alpha-orientation-6-p3-xmp.webp", Kind::Webp),
    ];
    let files = files.map(|(name, kind)| (name, fixture(name), kind));
    let mut said = String::new();
    let mut counted = BTreeMap::new();
    for at in 0..21_000 {
        let (name, body, kind) = &files[at % files.len()];
        let mut body = body.clone();
        let index = body.windows(4).position(|window| window == b"MPF\0");
        let index = index.map_or(0, |index| index + 4);
        if name.starts_with("multi") {
            let record = index + 66;
            let word =
                |body: &[u8], at: usize| u32::from_le_bytes(body[at..at + 4].try_into().unwrap());
            body[record..record + 4].copy_from_slice(&KINDS[next(8)].to_le_bytes());
            if let Some((marker, note)) = &notes[next(6)] {
                let second = index + word(&body, record + 8) as usize;
                let length = u16::try_from(note.len() + 2).unwrap().to_be_bytes();
                let segment = [&[0xff, *marker], &length[..], note.as_bytes()].concat();
                let size = word(&body, record + 4) + u32::try_from(segment.len()).unwrap();
                body[record + 4..record + 8].copy_from_slice(&size.to_le_bytes());
                body.splice(second + 2..second + 2, segment);
            }
        }
        for _ in 0..next(4) {
            let place = match next(3) {
                0 => next(body.len()),
                _ => index.saturating_sub(8) + next(90),
            };
            body[place] = BYTES[next(16)];
        }
        let code = code(&body, kind.name());
        *counted.entry(code).or_insert(0) += 1;
        said.push_str(code);
    }
    let expected = [
        ("-", 5_678),
        ("animated", 10_388),
        ("signature-mismatch", 1_012),
        ("undecodable", 3_922),
    ];
    assert_eq!(counted, BTreeMap::from(expected));
    assert_eq!(
        sha256(said.as_bytes()),
        "56fda216a632226037e8e3ab57f42dd8163a1a2a1f4979038b7addea474f1fc9"
    );
}
#[test]
fn what_the_maker_says_is_taken_whole_or_not_at_all() {
    let png = |made: &[u8]| read(made, Kind::Png);
    let drawn = png(b"{\"evidence\":[2,1,3]}\nabc").unwrap().unwrap();
    assert_eq!((drawn.kind, &drawn.bytes[..]), (Kind::Png, &b"abc"[..]));
    assert_eq!(drawn.sha256, sha256(b"abc"));
    for (word, refusal) in [
        ("undecodable", Refusal::Undecodable),
        ("too-many-pixels", Refusal::TooManyPixels),
        ("canonical-too-large", Refusal::DrawnTooLarge),
        ("signature-mismatch", Refusal::Mismatch),
    ] {
        let line = format!("{{\"refused\":\"{word}\"}}\n");
        assert_eq!(png(line.as_bytes()), Some(Err(refusal)));
    }
    for made in [
        "",
        "{}\n",
        "{\"evidence\":[2,1,3]}\nab",
        "{\"evidence\":[2,1,0]}\n",
        "{\"refused\":\"tired\"}\n",
    ] {
        assert_eq!(png(made.as_bytes()), None, "{made}");
    }
}

#[cfg(unix)]
#[tokio::test]
async fn nobodys_picture_is_taken_by_a_host_that_draws_other_ones() {
    let maker = |program: &str, library: &str| {
        Pictures::new(Maker::new(program.into(), library.into()).unwrap())
    };
    let body = CERTIFIED[2].body;
    // One says again what it was given and the other says nothing.
    for pictures in [maker("/bin/cat", "/dev/stdin"), maker("/bin/false", "/")] {
        assert!(!pictures.is_certified().await);
        let drawn = pictures.draw(body, "image/png").await;
        assert_eq!(drawn, Err(Refusal::Unavailable));
    }
    let places = LINE.try_acquire_many(PLACES as u32).unwrap();
    let pictures = maker("/bin/false", "/");
    assert_eq!(pictures.draw(body, "image/png").await, Err(Refusal::Busy));
    drop(places);
}
