//! The photos a listing needs before it can go on sale, each added or still needed and why. A
//! listing's page, Create listing and the Sell List draw the same list.
use corten::prelude::*;
use platform::ui::badge::{Badge, BadgeEmphasis, BadgeTone};

use super::account_home_page::humanized;
use crate::{
    api::{Coverage, Requirements},
    text::{Pilot, pilot},
};

/// The side of the card a photo shows, in words that read inside a sentence.
pub fn view(p: Pilot, kind: &str) -> String {
    match kind {
        "front" => p.listing_page_view_front().to_owned(),
        "back" => p.listing_page_view_back().to_owned(),
        "slab" => p.listing_page_view_slab().to_owned(),
        other => humanized(other).map_or_else(|| other.to_owned(), |words| words.to_lowercase()),
    }
}

/// Why a needed photo is still needed. `any` is whether there are photos to choose from.
fn unmet(p: Pilot, code: &str, any: bool) -> &'static str {
    match code {
        "slot-view-mismatch" => p.listing_page_unmet_view(),
        "slot-dimensions-too-small" => p.listing_page_unmet_small(),
        "slot-expired" => p.listing_page_unmet_old(),
        "duplicate-source" => p.listing_page_unmet_same(),
        _ if any => p.listing_page_unmet_missing(),
        _ => p.listing_page_unmet_first(),
    }
}

/// Nothing when the listing needs no photo.
#[component(css)]
pub fn PhotoChecks<'a>(p: Pilot, coverage: &'a Coverage, requirements: &'a Requirements) -> impl Render {
    let c = coverage;
    let enough = c.active_photo_count >= c.minimum_photo_count;
    // The count is worth a row of its own only when it asks for more than the views do.
    let count = c.minimum_photo_count as usize > c.slots.len() || (!enough && c.slots.is_empty());
    let size = |id: &str| {
        let slot = requirements.required_slots.iter().find(|slot| slot.slot_id == id)?;
        let (width, height) = (slot.minimum_width_pixels?, slot.minimum_height_pixels?);
        Some(p.listing_page_photo_size(pilot::ListingPagePhotoSize { width, height }).to_string())
    };
    html! {
        if count || !c.slots.is_empty() {
            <ul class={Checks}>
                for slot in &c.slots {
                    <li>
                        <span class={What}>{p.listing_page_photo_view(&view(p, &slot.view_kind))}</span>
                        <Mark p={p} done={slot.satisfied} />
                        if let Some(code) = slot.unmet_code.as_deref().filter(|_| !slot.satisfied) {
                            <span class={Why}>
                                {unmet(p, code, c.active_photo_count > 0)}
                                if let Some(size) = size(&slot.slot_id) {
                                    " " {size}
                                }
                            </span>
                        }
                    </li>
                }
                if count {
                    <li>
                        <span class={What}>
                            {p.listing_page_photo_count(pilot::ListingPagePhotoCount {
                                present: c.active_photo_count,
                                required: c.minimum_photo_count,
                            })}
                        </span>
                        <Mark p={p} done={enough} />
                    </li>
                }
            </ul>
        }
    }
}

#[component(css = PhotoChecks)]
fn Mark(p: Pilot, done: bool) -> impl Render {
    let tone = if done { BadgeTone::Success } else { BadgeTone::Warning };
    html! {
        <span class={Badge { tone, emphasis: BadgeEmphasis::Soft }}>
            {if done { p.listing_page_added() } else { p.listing_page_needed() }}
        </span>
    }
}
