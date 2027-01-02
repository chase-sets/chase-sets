//! Seller media is separate from a catalog reference, even on a single-unit listing.
use corten::{http::Uri, prelude::*};
use platform::ui::motion::{Effect, Motion, gesture};
use reqwest::Url;

use super::product_options::grader_name;
use crate::{
    api::{GalleryAsset, GalleryImage, Listing},
    text::Pilot,
};

#[derive(Id)]
struct SellerPhotoId;

fn local_host(url: &Url) -> bool {
    let Some(host) = url.host_str() else { return false };
    let host = host.trim_end_matches('.');
    host == "localhost"
        || host.ends_with(".localhost")
        || host.trim_matches(['[', ']']).parse::<std::net::IpAddr>().is_ok_and(|ip| {
            let ip = ip.to_canonical();
            ip.is_loopback() || ip.is_unspecified()
        })
}

fn usable(asset: &GalleryAsset, local: bool) -> bool {
    let url = &asset.public_url;
    if asset.width == 0 || asset.height == 0 || url.contains('\\') || url.starts_with("//") {
        return false;
    }
    let Ok(uri) = url.parse::<Uri>() else { return false };
    match (uri.scheme_str(), uri.authority()) {
        (Some(scheme), Some(host)) if !host.as_str().contains('@') && !host.host().is_empty() => {
            let Ok(parsed) = Url::parse(url) else { return false };
            if scheme == "https" {
                local || !local_host(&parsed)
            } else {
                local && scheme == "http" && matches!(host.host(), "localhost" | "127.0.0.1" | "[::1]")
            }
        }
        (None, None) => local && url.starts_with('/'),
        _ => false,
    }
}

struct Photo<'a> {
    image: &'a GalleryAsset,
    thumb: &'a GalleryAsset,
    alt: Option<&'a str>,
}

fn photo(row: &GalleryImage, local: bool) -> Option<Photo<'_>> {
    let best = |role: &str| row.assets.iter().filter(|a| a.role == role && usable(a, local)).max_by_key(|a| a.width);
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
    // Only a locally configured marketplace can use the development photo store on the buyer's machine.
    let local = Url::parse(crate::app::marketplace_origin()).is_ok_and(|url| local_host(&url));
    let photos: Vec<_> = evidence.into_iter().flat_map(|row| &row.public_gallery).filter_map(|row| photo(row, local)).collect();
    // The read answered and the seller has no photos. That is not a read that failed.
    let none = evidence.is_some_and(|row| row.public_gallery.is_empty());
    let multiple = evidence.is_some_and(|row| row.visible_quantity > 1)
        || listing.visible_quantity > Some(1)
        || listing.quantity_cap > Some(1);
    html! {
        <div class={Panel}>
            <div class={Caption}>
                <strong>{p.evidence_title()}</strong>
                if let Some(card) = grade {
                    <span class={Grade}>{&card.grading_company}" "{&card.grade}</span>
                    if let Some(name) = grader_name(&card.grading_company) {
                        <span class={Number}>{name}</span>
                    }
                    if let Some(number) = card.certification_number.as_deref().filter(|s| !s.trim().is_empty()) {
                        <span class={Number}>{p.evidence_certificate(number)}</span>
                    }
                }
            </div>
            if photos.is_empty() {
                <p class={Note}>{if none { p.evidence_none() } else { p.evidence_missing() }}</p>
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
            if !none {
                <div class={Foot}>
                    if multiple && !photos.is_empty() {
                        <p class={Note}>{p.evidence_multiple()}</p>
                    }
                    <a href={refresh}>{p.evidence_refresh()}</a>
                </div>
            }
        </div>
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn asset(role: &str, url: &str) -> GalleryAsset {
        GalleryAsset { role: role.into(), public_url: url.into(), width: 480, height: 640, density: None }
    }

    #[test]
    fn hosted_evidence_omits_local_photos_and_uses_only_displayable_renditions() {
        let mut row = GalleryImage {
            photo_id: "front".into(),
            alt_text: None,
            assets: vec![
                asset("catalog-detail", "http://localhost:6182/marketplace-listing-photos/front.png"),
                asset("thumbnail", "https://[::1]/small.png"),
            ],
        };
        assert!(photo(&row, false).is_none());
        assert!(photo(&row, true).is_some());
        row.assets.push(asset("search-card", "https://assets.example/front.png"));
        let chosen = photo(&row, false).unwrap();
        assert_eq!(chosen.image.public_url, "https://assets.example/front.png");
        assert_eq!(chosen.thumb.public_url, chosen.image.public_url);
    }

    #[test]
    fn hosted_evidence_requires_absolute_https_away_from_loopback() {
        for url in [
            "/fake-cdn/front.svg",
            "//localhost/front.png",
            "http://assets.example/front.png",
            "https://user@assets.example/front.png",
            "https://LOCALHOST./front.png",
            "https://photos.localhost/front.png",
            "https://127.1/front.png",
            "https://0.0.0.0/front.png",
            "https://[::]/front.png",
            "https://[::ffff:127.0.0.1]/front.png",
        ] {
            assert!(!usable(&asset("catalog-detail", url), false), "{url}");
        }
        assert!(usable(&asset("catalog-detail", "/fake-cdn/front.svg"), true));
    }
}
