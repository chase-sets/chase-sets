//! The kit's Button in the kinds pages use, at the usual size:
//! `<button type="submit" class={primary()}>`. A page has one primary action; what stands beside it
//! is `outline`, a way out or a lesser choice is `ghost`, and `destructive` is for the confirmation
//! of something that cannot be undone, not for the button that opens it, nor for taking a row off a
//! list it can be put back on. `check:corten-paint-drift` refuses a `destructive` opener.
use crate::ui::button::{Button, ButtonSize, ButtonVariant};

const fn button(variant: ButtonVariant) -> Button {
    Button { variant, size: ButtonSize::Md }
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
