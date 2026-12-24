//! Ink & Foil interaction looks. Apply Controls to a group, not to the page.
//! Movement never changes the displayed price, quantity, or result of an action.
use corten::prelude::*;

corten::script::script!(pub mod gesture = "gesture.js");
corten::script::script!(pub mod page = "page_transition.js");

#[derive(Clone, Copy)]
pub enum Effect {
    /// Press feedback for the group's links, buttons and summaries.
    Controls,
    /// A small anchored menu or search suggestion surface.
    Pop,
    /// A bottom sheet on phones, a short reveal for a centered desktop dialog.
    Sheet,
    /// A radio-backed image gallery, enhanced with horizontal swiping.
    Gallery,
}

#[component(css)]
pub fn Motion(effect: Effect) -> impl ClassList {
    match effect {
        Effect::Controls => Controls,
        Effect::Pop => Pop,
        Effect::Sheet => Sheet,
        Effect::Gallery => Gallery,
    }
}

/// Shared page transition and history behavior for a layout's stable `<main>` element, and the line
/// that says a page is on its way while Corten marks that element busy.
#[component(css = Motion)]
pub fn PageTransition() -> impl ClassList {
    PageSurface
}

/// A supplementary gesture target. Keep an explicit close control and do not put
/// a grip on a confirmation dialog, a draft that would be lost, or a pending write.
#[component(css = Motion)]
pub fn SheetGrip() -> impl Render {
    html! { <div class={Grip} aria-hidden="true" hidden on:connect={gesture::grip(target, signal)}></div> }
}
