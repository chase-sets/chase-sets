//! A picture that shows what happened to an order, drawn anew: `decodeRaster` and
//! `encodeSupportEvidenceRaster` of Platform Operations' `evidence-canonicalization.ts`. Only its
//! pixels go on, so nothing else the file held does.
use crate::{
    picture::Told,
    vips::{Api, Asked, Input, Kind, Output},
};
use serde_json::{Value, json};

/// What a picture is drawn on where a JPEG lets something through.
const WHITE: [f64; 3] = [255.0; 3];

/// What its caller says of a picture, and the most that is made of it.
pub struct Wanted {
    kind: Kind,
    pixels: i64,
    bytes: usize,
}

impl Wanted {
    pub fn read(told: &Value) -> Option<Self> {
        Some(Self {
            kind: match told["evidence"].as_str()? {
                "image/jpeg" => Kind::Jpeg,
                "image/png" => Kind::Png,
                "image/webp" => Kind::Webp,
                _ => return None,
            },
            pixels: told["pixels"].as_i64().filter(|most| *most > 0)?,
            bytes: usize::try_from(told["bytes"].as_u64()?).ok()?,
        })
    }

    /// `CANONICAL_ENCODINGS`
    fn output(&self) -> Output {
        match self.kind {
            Kind::Png => Output::Png,
            Kind::Webp => Output::Webp {
                quality: 80,
                effort: 6,
                lossless: true,
            },
            _ => Output::Jpeg {
                quality: 90,
                whole: true,
            },
        }
    }
}

/// The picture, or the word for what is wrong with it. An error is one of this program.
pub fn made(api: Api, wanted: &Wanted, body: &[u8]) -> Result<Told, String> {
    let refused = |word: &str| Ok(Told(json!({ "refused": word }), Vec::new()));
    // Only the header is read here, so nothing is decoded of a picture with too many pixels.
    let api = api.of_at_most(i64::MAX);
    let Ok((kind, width, height)) = api.header(body) else {
        return refused("undecodable");
    };
    if kind != wanted.kind {
        return refused("signature-mismatch");
    }
    if i64::from(width) * i64::from(height) > wanted.pixels {
        return refused("too-many-pixels");
    }
    let asked = Asked {
        upright: true,
        profiled: true,
        ..Asked::default()
    };
    let Ok(pixels) = api.run(Input::Encoded(body), &asked, Output::Raw) else {
        return refused("undecodable");
    };
    let asked = Asked {
        flatten: matches!(wanted.kind, Kind::Jpeg).then_some(WHITE),
        ..Asked::default()
    };
    let drawn = api.run(Input::Raw(&pixels), &asked, wanted.output())?;
    if drawn.bytes.len() > wanted.bytes {
        return refused("canonical-too-large");
    }
    let line = json!({ "evidence": [drawn.width, drawn.height, drawn.bytes.len()] });
    Ok(Told(line, vec![drawn.bytes]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_request_says_what_the_picture_is_and_how_large_it_may_be() {
        let read = |told: Value| Wanted::read(&told).map(|of| (of.kind, of.pixels, of.bytes));
        let told = json!({ "evidence": "image/png", "pixels": 25, "bytes": 10 });
        assert_eq!(read(told), Some((Kind::Png, 25, 10)));
        for told in [
            json!({ "evidence": "image/gif", "pixels": 25, "bytes": 10 }),
            json!({ "evidence": "image/png", "pixels": 0, "bytes": 10 }),
            json!({ "evidence": "image/png", "pixels": 25 }),
            json!({ "evidence": true, "pixels": 25, "bytes": 10 }),
        ] {
            assert_eq!(read(told.clone()), None, "{told}");
        }
    }
}
