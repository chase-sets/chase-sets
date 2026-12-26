//! Which contexts' commits are announced to the wake relay. The TypeScript API decides it from its
//! registry and two settings; the settings are the same ones here.

use chase_sets_projection_runner::js;

/// The contexts whose entry in `infrastructure/platform-runtime/source-context-wake-registry/`
/// has `eventStoreWakeNotifications`.
pub const ACTIVE: [&str; 11] = [
    "catalog",
    "checkout",
    "commercial-terms",
    "identity",
    "inventory",
    "marketplace",
    "ordering",
    "payments",
    "platform-operations",
    "public-presence",
    "settlement",
];

/// Off unless it is unset or says yes.
const ENABLED: &str = "PLATFORM_EVENT_STORE_WAKE_NOTIFICATIONS_ENABLED";
/// The contexts that may, separated by commas. Unset or `*`, every active one.
const SOURCES: &str = "PLATFORM_PROJECTION_WAKE_SOURCE_CONTEXTS";

/// The contexts whose appends are announced.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct Wakes(Vec<&'static str>);

impl Wakes {
    pub fn from(var: impl Fn(&str) -> Option<String>) -> Self {
        let set = |name: &str| {
            var(name)
                .map(|value| js::trim(&value).to_owned())
                .filter(|value| !value.is_empty())
        };
        let is_yes = |value: String| {
            ["1", "true", "yes", "on"]
                .iter()
                .any(|yes| value.eq_ignore_ascii_case(yes))
        };
        if !set(ENABLED).is_none_or(is_yes) {
            return Self::default();
        }
        let named = set(SOURCES).filter(|names| names != "*");
        let may = |context: &&str| {
            named.as_ref().is_none_or(|names| {
                let mut names = names.split(',').map(js::trim);
                names.any(|name| name == *context)
            })
        };
        Self(ACTIVE.into_iter().filter(may).collect())
    }

    pub fn on(&self, context: &str) -> bool {
        self.0.contains(&context)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn on(enabled: Option<&str>, sources: Option<&str>) -> Vec<&'static str> {
        let value = |name: &str| match name {
            ENABLED => enabled,
            SOURCES => sources,
            other => panic!("{other} is not read"),
        };
        Wakes::from(|name| value(name).map(str::to_owned)).0
    }

    #[test]
    fn every_active_context_is_announced_until_a_setting_says_otherwise() {
        for enabled in [
            None,
            Some(""),
            Some(" "),
            Some("1"),
            Some(" True\n"),
            Some("ON"),
        ] {
            for sources in [None, Some(" "), Some(" * ")] {
                assert_eq!(on(enabled, sources), ACTIVE, "{enabled:?} {sources:?}");
            }
        }
        for enabled in ["false", "0", "no", "enabled", "true,"] {
            assert!(on(Some(enabled), None).is_empty(), "{enabled}");
        }
    }

    #[test]
    fn named_contexts_are_announced_if_they_are_active() {
        assert_eq!(
            on(None, Some(" settlement, collections,,catalog ")),
            ["catalog", "settlement"]
        );
        for none in [",", "*,", "Catalog", "catalog settlement"] {
            assert!(on(None, Some(none)).is_empty(), "{none}");
        }
        assert!(on(Some("off"), Some("catalog")).is_empty());
    }
}
