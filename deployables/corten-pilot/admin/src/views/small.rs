//! `platform::buttons` at the kit's small size, for the actions in a row, a card or a dialog:
//! `<button type="submit" class={small::outline()}>`. Small is a 44px target at every width.
use platform::ui::button::{Button, ButtonSize, ButtonVariant};

const fn button(variant: ButtonVariant) -> Button {
    Button { variant, size: ButtonSize::Sm }
}

pub const fn primary() -> Button {
    button(ButtonVariant::Primary)
}

pub const fn outline() -> Button {
    button(ButtonVariant::Outline)
}

pub const fn ghost() -> Button {
    button(ButtonVariant::Ghost)
}

pub const fn destructive() -> Button {
    button(ButtonVariant::Destructive)
}
