//! Seller media is separate from a catalog reference, even on a single-unit listing.
use corten::{http::Uri, prelude::*};
use platform::ui::motion::{Effect, Motion, gesture};

use crate::{
    api::{GalleryAsset, GalleryImage, Listing},
    text::Pilot,
};

#[derive(Id)]
struct SellerPhotoId;

fn usable(asset: &GalleryAsset) -> bool {
    let url = &asset.public_url;
    if asset.width == 0 || asset.height == 0 || url.contains('\\') || url.starts_with("//") {
        return false;
    }
    let Ok(uri) = url.parse::<Uri>() else { return false };
    match (uri.scheme_str(), uri.authority()) {
        (Some(scheme), Some(host)) if !host.as_str().contains('@') && !host.host().is_empty() => {
            scheme == "https" || (scheme == "http" && matches!(host.host(), "localhost" | "127.0.0.1" | "[::1]"))
        }
        (None, None) => url.starts_with('/'),
        _ => false,
    }
}

struct Photo<'a> {
    image: &'a GalleryAsset,
    thumb: &'a GalleryAsset,
    alt: Option<&'a str>,
}

fn photo(row: &GalleryImage) -> Option<Photo<'_>> {
    let best = |role: &str| row.assets.iter().filter(|a| a.role == role && usable(a)).max_by_key(|a| a.width);
    let image = best("catalog-detail").or_else(|| best("search-card")).or_else(|| best("thumbnail"))?;
    Some(Photo {
        image,
        thumb: best("thumbnail").unwrap_or(image),
        alt: row.alt_text.as_deref().map(str::trim).filter(|s| !s.is_empty()),
    })
}

#[component(css)]
pub fn ListingEvidence<'a>(p: Pilot, listing: &'a Listing, refresh: &'a str) -> impl Render {
    let evidence = listing.evidence.as_deref();
    let grade = listing.graded_card.as_ref().filter(|card| !card.grading_company.is_empty() && !card.grade.is_empty());
    let photos: Vec<_> = evidence.into_iter().flat_map(|row| &row.public_gallery).filter_map(photo).collect();
    let multiple = evidence.is_some_and(|row| row.visible_quantity > 1)
        || listing.visible_quantity > Some(1)
        || listing.quantity_cap > Some(1);
    html! {
        <div class={Panel}>
            <div class={Caption}>
                <strong>{p.evidence_title()}</strong>
                if let Some(card) = grade {
                    <span class={Grade}>{&card.grading_company}" "{&card.grade}</span>
                    if let Some(number) = card.certification_number.as_deref().filter(|s| !s.trim().is_empty()) {
                        <span class={Number}>{p.evidence_certificate(number)}</span>
                    }
                }
            </div>
            if photos.is_empty() {
                <p class={Note}>{p.evidence_missing()}</p>
            } else {
                <div
                    class={(Gallery, Motion { effect: Effect::Gallery })}
                    role="radiogroup"
                    aria-label={p.evidence_title()}
                    on:connect={gesture::photos(target, signal)}
                >
                    for (i, shot) in photos.iter().enumerate() {
                        <label class={Thumb}>
                            <input
                                type="radio"
                                id={(SellerPhotoId, "-", i)}
                                name="seller-gallery"
                                checked={i == 0}
                                aria-label={p.evidence_photo(i + 1)}
                            >
                            <img
                                src={&super::on_marketplace(&shot.thumb.public_url)}
                                alt=""
                                width="56"
                                height="56"
                                referrerpolicy="no-referrer"
                                loading="lazy"
                                decoding="async"
                            >
                        </label>
                        <img
                            class={Shot}
                            draggable="false"
                            src={&super::on_marketplace(&shot.image.public_url)}
                            width={shot.image.width}
                            height={shot.image.height}
                            referrerpolicy="no-referrer"
                            loading={if i == 0 { "eager" } else { "lazy" }}
                            alt={shot.alt.map(str::to_owned).unwrap_or_else(|| p.evidence_photo(i + 1).to_string())}
                        >
                    }
                </div>
            }
            <div class={Foot}>
                if multiple && !photos.is_empty() {
                    <p class={Note}>{p.evidence_multiple()}</p>
                }
                <a href={refresh}>{p.evidence_refresh()}</a>
            </div>
        </div>
    }
}
