//! The access section's views. Each component's stylesheet is next to it in `views/`; together
//! they are the area's stylesheet.
use corten::Component;

mod access_page;
mod account_page;

pub use access_page::{AccessPage, accounts, api_keys, invitations, memberships, sessions, users};
pub use account_page::{AccountPage, SessionPage};

/// The area's components: its stylesheet. An account's tabs are the shared `TabStrip`.
pub const COMPONENTS: &[Component] = &[
    platform::ui::tabs::Tabs,
    platform::ui::tab_strip::TabStrip,
    AccessPage,
    AccountPage,
    corten_ui::TabGroup,
    corten_ui::CopyButton,
];
