//! A photo of a seller's listing: `drawListingPhoto` with `sharpListingPhotoImageProcessor` of
//! Marketplace's `listing-photo-normalization.ts`, and the JPEG of its `getListingPhotoJpeg`.
use crate::{
    picture::{Told, hex},
    vips::{Api, Asked, Input, Output},
};
use serde_json::json;

/// `LISTING_PHOTO_VARIANT_SPECS`: each width and quality.
const SIZES: [(i32, i32); 6] = [
    (96, 82),
    (192, 82),
    (160, 84),
    (320, 84),
    (480, 86),
    (960, 86),
];
/// `STORED_PHOTO_LONGEST_SIDE` and `STORED_PHOTO_QUALITY`
const LONGEST: i32 = 4032;
const QUALITY: i32 = 95;
/// `LISTING_PHOTO_JPEG_BACKGROUND` and `LISTING_PHOTO_JPEG_QUALITY`
const WHITE: [f64; 3] = [255.0; 3];
const JPEG: Output = Output::Jpeg {
    quality: 90,
    whole: false,
};

fn webp(quality: i32) -> Output {
    Output::Webp {
        quality,
        effort: 4,
        lossless: false,
    }
}

/// The largest copy that is kept of a photo and its sizes. The inner error is about the photo
/// itself, which cannot be read or has nothing left once its ground is cut away.
pub fn made(api: &Api, body: &[u8]) -> Result<Result<Told, String>, String> {
    let asked = Asked {
        upright: true,
        trim: Some(None),
        width: Some(LONGEST),
        height: Some(LONGEST),
        ..Asked::default()
    };
    let kept = api
        .size(body)
        .and_then(|_| api.run(Input::Encoded(body), &asked, webp(QUALITY)));
    let kept = match kept {
        Ok(kept) => kept.bytes,
        Err(words) => return Ok(Err(words)),
    };
    let (width, height) = api.size(&kept)?;
    let shown = hex(&kept);
    let mut sizes = Vec::new();
    let mut bodies = Vec::new();
    for (width, quality) in SIZES {
        let asked = Asked {
            width: Some(width),
            ..Asked::default()
        };
        let size = api.run(Input::Encoded(&kept), &asked, webp(quality))?;
        sizes.push(json!([size.width, size.height, size.bytes.len()]));
        bodies.push(size.bytes);
    }
    let line = json!({ "source": [width, height, kept.len()], "shown": shown, "sizes": sizes });
    bodies.insert(0, kept);
    Ok(Ok(Told(line, bodies)))
}

/// The copy that is kept of a photo as a JPEG, for a seller who sells it elsewhere too.
pub fn jpeg(api: &Api, kept: &[u8]) -> Result<Told, String> {
    let asked = Asked {
        flatten: Some(WHITE),
        ..Asked::default()
    };
    let made = api.run(Input::Encoded(kept), &asked, JPEG)?;
    let line = json!({ "jpeg": [made.width, made.height, made.bytes.len()] });
    Ok(Told(line, vec![made.bytes]))
}
