//! What a page says apart from its content: something went wrong, needs doing, is done or is worth
//! knowing. It is the kit's soft `Alert` as the classes of an element you write, so the element keeps
//! its own role, focus, id and what a script does with it:
//! `<div class={Callout::WARNING} role="alert" tabindex="-1" autofocus>`. Where none of that is needed,
//! `<Alert variant={..} emphasis={AlertEmphasis::Soft}>` draws the same box.
use crate::ui::alert::AlertVariant;
use corten::prelude::*;

#[component(css)]
pub fn Callout(variant: AlertVariant) -> impl ClassList {
    (Callout, SoftAlert { variant })
}

impl Callout {
    pub const INFO: Self = Self { variant: AlertVariant::Info };
    pub const SUCCESS: Self = Self { variant: AlertVariant::Success };
    pub const WARNING: Self = Self { variant: AlertVariant::Warning };
    pub const DANGER: Self = Self { variant: AlertVariant::Destructive };
}

/// Beside a `Callout` that something follows, on a page whose parts have no gap of their own.
#[component(css = Callout)]
pub fn CalloutApart() -> impl ClassList {
    Apart
}

/// Beside a `Callout`: what it says and its action share a row where both fit. Put more than one
/// line of text in one element.
#[component(css = Callout)]
pub fn CalloutBeside() -> impl ClassList {
    Beside
}

#[component(css = crate::ui::alert::Alert)]
fn SoftAlert(variant: AlertVariant) -> impl ClassList {
    let variant = match variant {
        AlertVariant::Neutral => Neutral,
        AlertVariant::Info => Info,
        AlertVariant::Success => Success,
        AlertVariant::Warning => Warning,
        AlertVariant::Destructive => Destructive,
    };
    (Alert, variant, Soft)
}
