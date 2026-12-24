use corten::prelude::*;

/// Chase Sets surface paint, independent of an element's layout, spacing, and semantics.
///
/// The role contract is documented in `packages/design-system/INK_FOIL_LANGUAGE.md`; keep this
/// enum in lockstep with that cross-platform vocabulary.
///
/// Each role is emitted inside this component's stylesheet namespace. Keeping the role in that
/// namespace lets screens use local names such as `spotlight` without inheriting the design
/// system's campaign paint.
pub enum Elevation {
    Flush,
    Tinted,
    Outlined,
    Elevated,
    /// A narrative surface for editorial, campaign, or explanatory content.
    Editorial,
    /// A high-attention surface for a primary moment or conversion. It is dark in both color
    /// modes, so its element also carries `data-theme="dark"`: what sits inside then reads the
    /// dark palette too (`check:corten-paint-drift` holds the pair together).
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
