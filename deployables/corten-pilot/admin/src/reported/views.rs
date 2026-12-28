//! Reported Content's views. Each component's stylesheet is next to it in `views/`; together they
//! are the area's stylesheet.
use corten::Component;

mod reported_page;

pub use reported_page::{
    AlertPage, ItemPage, ReportedPage, RisksPage, action_name, alert_kind, person, risk_action, target_type, when,
};

/// The area's components: its stylesheet.
pub const COMPONENTS: &[Component] = &[ReportedPage, crate::views::RecordId, corten_ui::CopyButton];
