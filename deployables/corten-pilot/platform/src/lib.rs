//! What the pilot's apps share: the platform API called as the signed-in user ([`api`]), signing in through Auth's API ([`auth`]), the
//! read-after-write receipt ([`receipt`]), the realtime stream's changes ([`realtime`]), a durable job's status ([`jobs`]), the React apps' nav rules ([`nav`]), the session cookie
//! and color mode ([`session`]), the visitor's address behind a trusted proxy ([`client`]), the design system's tokens ([`theme`]) and glyphs ([`glyphs`]), and the page parts both
//! apps draw ([`section`], a part behind its title, [`fold`], a search field's glyph, [`search`], a field with its unit, [`unit_box`], and a time series, [`chart`]), and what an amount of money is
//! ([`money`]). Each app owns its screens, its shell and its API calls.
pub mod api;
pub mod auth;
pub mod brand_mark;
#[cfg(feature = "web-ui")]
pub mod buttons;
#[cfg(feature = "web-ui")]
pub mod callout;
pub mod catalog_art;
#[cfg(feature = "web-ui")]
pub mod chart;
#[cfg(feature = "web-ui")]
pub mod fold;
// Written by scripts/export.mjs, as `export.mjs --check` compares it.
#[cfg(feature = "web-ui")]
#[rustfmt::skip]
pub mod glyphs;
#[cfg(feature = "web-ui")]
pub mod heading;
#[cfg(feature = "web-ui")]
pub mod ink_foil;
pub mod jobs;
pub mod money;
pub mod nav;
pub mod numeric_value;
pub mod post_write;
pub mod printing;
pub mod realtime;
pub mod receipt;
#[cfg(feature = "web-ui")]
pub mod search;
#[cfg(feature = "web-ui")]
pub mod section;
pub mod session;
#[cfg(test)]
mod stand_in;
pub mod surface;
#[cfg(feature = "otlp")]
pub mod telemetry;
#[cfg(feature = "web-ui")]
pub mod theme;
#[cfg(feature = "web-ui")]
pub mod ui;
#[cfg(feature = "web-ui")]
pub mod unit_box;
