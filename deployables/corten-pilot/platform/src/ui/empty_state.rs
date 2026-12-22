//! A calm, actionable empty state for a page section.
//!
//! The title is visible text and the section's accessible name. The caller owns the explanation
//! and actions so the next step remains specific to the workflow. Use this for an intentional
//! empty state, not loading or failure; those states need their own status semantics.
use corten::prelude::*;

/// A reusable empty state with a visible title and caller-owned description/actions.
#[component(css)]
pub fn EmptyState<'a, C: Render>(title: &'a str, children: C) -> impl Render {
    html! {
        <section class={EmptyState} aria-label={title} data-state="empty">
            <p class={Title}>{title}</p>
            <div class={Body}>{children}</div>
        </section>
    }
}
