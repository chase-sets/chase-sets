use corten::prelude::*;
use platform::ui::badge::{Badge, BadgeEmphasis, BadgeTone};

/// The kit's Badge for a status or a tag: tinted with its tone, and only outlined when it has none.
pub const fn toned(tone: BadgeTone) -> Badge {
    let emphasis = match tone {
        BadgeTone::Neutral => BadgeEmphasis::Outline,
        _ => BadgeEmphasis::Soft,
    };
    Badge { tone, emphasis }
}

/// `toned`, for a page that names its tones in words (its `data-tone`, or a component's argument).
pub fn toned_by_name(tone: &str) -> Badge {
    toned(match tone {
        "good" | "success" => BadgeTone::Success,
        "warn" | "warning" => BadgeTone::Warning,
        "bad" | "danger" => BadgeTone::Destructive,
        "info" => BadgeTone::Info,
        _ => BadgeTone::Neutral,
    })
}

/// A policy's status, toned as admin-web tones it: active is success, retired neutral, any
/// other status (a draft) a warning.
#[component]
pub fn StatusBadge<'a>(status: &'a str) -> impl Render {
    let tone = match status {
        "active" => BadgeTone::Success,
        "retired" => BadgeTone::Neutral,
        _ => BadgeTone::Warning,
    };
    html! { <span class={toned(tone)}>{status}</span> }
}
