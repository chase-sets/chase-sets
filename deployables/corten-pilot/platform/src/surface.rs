use corten::prelude::*;

/// Chase Sets surface paint, independent of an element's layout, spacing, and semantics.
pub enum Elevation {
    Flush,
    Tinted,
    Outlined,
    Elevated,
    /// A narrative surface for editorial, campaign, or explanatory content.
    Editorial,
    /// A high-attention surface for a primary moment or conversion.
    Spotlight,
    /// A structured surface for sequential process content.
    Process,
}

#[component(css)]
pub fn Surface(elevation: Elevation) -> impl ClassList {
    match elevation {
        Elevation::Flush => Flush,
        Elevation::Tinted => Tinted,
        Elevation::Outlined => Outlined,
        Elevation::Elevated => Elevated,
        Elevation::Editorial => Editorial,
        Elevation::Spotlight => Spotlight,
        Elevation::Process => Process,
    }
}
