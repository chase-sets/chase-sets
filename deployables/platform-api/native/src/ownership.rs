//! Which requests this process answers itself. The relay sends every other request to the
//! TypeScript API, so an unlisted method or path always reaches the server that knows it.

use crate::unported;
use chase_sets_api_mounts::{Context, Mount, Relayed, Rule, coerce};
use chase_sets_event_store::room::Sizes;
use corten::http::{HeaderMap, Method};
use std::fmt;

/// A route this process answers, and the context it belongs to.
#[derive(Clone, Copy, Debug)]
pub struct Owned {
    pub mount: &'static Mount,
    pub rule: &'static Rule,
}

/// Why the TypeScript API answers a request.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum Why {
    /// Its path could be read in two ways.
    UnclearPath,
    /// No context of this build has a rule for it.
    NoRule,
    /// Its context is not enabled.
    NotEnabled,
    /// The configuration names the route, or all writes of its context.
    Excepted,
    /// Another setting, or the lack of one, leaves the route there.
    Setting,
    /// The context answers the route, but not what this request asks of it.
    Asked,
    /// The handler left it there.
    Handler,
    /// It needs more memory than one request may have here.
    NoRoom,
}

impl Why {
    /// As metrics and the log name it.
    pub const fn name(self) -> &'static str {
        match self {
            Self::UnclearPath => "unclear-path",
            Self::NoRule => "no-rule",
            Self::NotEnabled => "not-enabled",
            Self::Excepted => "excepted",
            Self::Setting => "setting",
            Self::Asked => "asked",
            Self::Handler => "handler",
            Self::NoRoom => "no-room",
        }
    }
}

/// A request that is left to the TypeScript API.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct Left {
    /// The route as this build lists it. None where it lists none, and never the path that was asked for.
    pub route: Option<&'static str>,
    /// Without a route, what the path begins with, if a route that is listed begins like it.
    pub area: Option<&'static str>,
    pub why: Why,
}

impl Left {
    /// Whether no API has such a route. `unported` lists those that only the TypeScript API has. A path that could
    /// be read in two ways may mean a route, so it isn't one of these.
    pub const fn is_unknown(&self) -> bool {
        self.route.is_none() && matches!(self.why, Why::NoRule)
    }
}

#[derive(Debug, Eq, PartialEq)]
pub enum OwnershipRefused {
    UnknownContext(String),
    RepeatedContext(String),
    /// An exception that names no route of an enabled context hands nothing back.
    UnknownRoute(String),
    /// Nor does one of the writes of a context that is not enabled.
    UnknownWrites(String),
}

impl fmt::Display for OwnershipRefused {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnknownContext(name) => write!(f, "no native context is named {name:?}"),
            Self::RepeatedContext(name) => write!(f, "the context {name:?} is listed twice"),
            Self::UnknownRoute(route) => write!(f, "no enabled context has the route {route:?}"),
            Self::UnknownWrites(name) => write!(f, "no enabled context is named {name:?}"),
        }
    }
}

/// The enabled contexts and their routes.
#[derive(Debug, Default)]
pub struct Ownership {
    contexts: Vec<&'static Context>,
    /// The contexts of this build that are not enabled.
    others: Vec<&'static Context>,
    routes: Vec<Route>,
    relayed: Vec<&'static Relayed>,
    /// Those of them that only a missing setting leaves there.
    unset: Vec<&'static Relayed>,
    /// What the answers of this host may hold.
    sizes: Sizes,
}

/// A route handed back stays known, so that a broader one of its context does not answer for it.
#[derive(Debug)]
struct Route {
    owned: Owned,
    /// Why it was handed back.
    handed_back: Option<Why>,
}

/// After the name of a context: all of its writes, those it gains later too.
const WRITES: &str = ":writes";

fn listed(value: &str) -> impl Iterator<Item = &str> {
    value
        .split(',')
        .map(str::trim)
        .filter(|entry| !entry.is_empty())
}

impl Ownership {
    /// `enabled` names contexts of `known`, `except` what to hand back: single routes (`POST /api/...`)
    /// or all writes of a context (`lists:writes`), which is every route but its `GET`s. Both are
    /// separated by commas. Neither ignores an entry it does not know.
    pub fn new(
        known: &[&'static Context],
        enabled: &str,
        except: &str,
    ) -> Result<Self, OwnershipRefused> {
        let mut owned = Self::default();
        for name in listed(enabled) {
            let context = *known
                .iter()
                .find(|context| context.mount.name == name)
                .ok_or_else(|| OwnershipRefused::UnknownContext(name.to_owned()))?;
            if owned.contexts.iter().any(|one| one.mount.name == name) {
                return Err(OwnershipRefused::RepeatedContext(name.to_owned()));
            }
            let mount = context.mount;
            owned.contexts.push(context);
            owned.routes.extend(mount.rules.iter().map(|rule| Route {
                owned: Owned { mount, rule },
                handed_back: None,
            }));
        }
        let is_enabled = |context: &&&'static Context| {
            let mut enabled = owned.contexts.iter();
            enabled.any(|one| one.mount.name == context.mount.name)
        };
        let others = known.iter().filter(|context| !is_enabled(context));
        owned.others = others.copied().collect();
        // One context relays the routes of another, but only until that one answers them itself.
        for mount in owned.contexts.iter().map(|context| context.mount) {
            let answered = |one: &&Relayed| {
                let mut others = owned.routes.iter().map(|route| route.owned);
                one.asked.is_none()
                    && others.any(|other| {
                        other.mount.name != mount.name
                            && other.rule.method == one.method
                            && other.rule.path == one.path
                    })
            };
            let relayed = mount.relayed.iter().filter(|one| !answered(one));
            owned.relayed.extend(relayed);
        }
        let writes = |entry: &&str| entry.ends_with(WRITES);
        for route in listed(except).filter(|entry| !writes(entry)) {
            let unknown = || OwnershipRefused::UnknownRoute(route.to_owned());
            let (method, path) = route.split_once(' ').ok_or_else(unknown)?;
            let named = |route: &&mut Route| {
                let rule = route.owned.rule;
                route.handed_back.is_none()
                    && rule.method.as_str() == method
                    && rule.path == path.trim_start()
            };
            let route = owned.routes.iter_mut().find(named).ok_or_else(unknown)?;
            route.handed_back = Some(Why::Excepted);
        }
        let mut named = Vec::new();
        for name in listed(except).filter_map(|entry| entry.strip_suffix(WRITES)) {
            if !owned.contexts.iter().any(|one| one.mount.name == name) {
                return Err(OwnershipRefused::UnknownWrites(name.to_owned()));
            }
            if named.contains(&name) {
                return Err(OwnershipRefused::RepeatedContext(name.to_owned()));
            }
            named.push(name);
            for route in &mut owned.routes {
                let Owned { mount, rule } = route.owned;
                if mount.name == name && rule.method != Method::GET {
                    route.handed_back = Some(Why::Excepted);
                }
            }
        }
        Ok(owned)
    }

    /// Leaves a route to the TypeScript API because of another setting. Here it does not matter
    /// whether an enabled context has it. False where it was not answered here before.
    pub fn hand_back(&mut self, method: &Method, path: &str) -> bool {
        let named = |route: &&mut Route| {
            let rule = route.owned.rule;
            route.handed_back.is_none() && rule.method == *method && rule.path == path
        };
        let route = self.routes.iter_mut().find(named);
        route
            .map(|route| route.handed_back = Some(Why::Setting))
            .is_some()
    }

    /// Answers here what a context relays only for want of a setting.
    pub fn take_over(&mut self, taken: &Relayed) {
        self.relayed.retain(|one| *one != taken);
    }

    /// Tells what a context relays only for want of a setting as that, and not as what the request asked.
    pub fn lacks_setting(&mut self, relayed: &'static Relayed) {
        self.unset.push(relayed);
    }

    /// Takes as large bodies as there is room for.
    pub fn has_room(&mut self, sizes: Sizes) {
        self.sizes = sizes;
    }

    /// Whether any change of this context is made here. A route that is not a `GET` counts as one, as in
    /// `<context>:writes`.
    pub fn makes_changes(&self, context: &str) -> bool {
        self.routes.iter().any(|route| {
            let Owned { mount, rule } = route.owned;
            route.handed_back.is_none() && mount.name == context && rule.method != Method::GET
        })
    }

    /// Whether a context is enabled.
    pub fn has(&self, name: &str) -> bool {
        self.contexts.iter().any(|one| one.mount.name == name)
    }

    pub fn contexts(&self) -> &[&'static Context] {
        &self.contexts
    }

    /// The rules this process answers by, but for requests that something about them leaves to the
    /// TypeScript API.
    pub fn answered(&self) -> impl Iterator<Item = &'static Rule> {
        let left = |rule: &Rule| {
            let mut relayed = self.relayed.iter();
            relayed.any(|one| {
                one.asked.is_none() && one.method == rule.method && one.path == rule.path
            })
        };
        let kept = self
            .routes
            .iter()
            .filter(|route| route.handed_back.is_none());
        kept.map(|route| route.owned.rule)
            .filter(move |rule| !left(rule))
    }

    /// The route of a request this process answers.
    pub fn route(
        &self,
        method: &Method,
        path: &str,
        query: Option<&str>,
        headers: &HeaderMap,
    ) -> Option<Owned> {
        self.decide(method, path, query, headers).ok()
    }

    /// The route of a request this process answers, or why it does not. `HEAD` is a `GET` whose body is
    /// dropped, as in the TypeScript API. A path the two could read differently has no route: the
    /// TypeScript API decides what it means.
    pub fn decide(
        &self,
        method: &Method,
        path: &str,
        query: Option<&str>,
        headers: &HeaderMap,
    ) -> Result<Owned, Left> {
        let segments = path.strip_prefix('/').map(|rest| rest.split('/'));
        if !segments.is_some_and(|mut segments| segments.all(is_plain)) {
            return Err(Left {
                route: None,
                area: None,
                why: Why::UnclearPath,
            });
        }
        // What a context relays of `HEAD` alone it answers when it is a `GET`.
        let head = self.relayed.iter().find(|one| {
            one.method == *method && *method == Method::HEAD && matches(one.path, path)
        });
        if let Some(one) = head {
            return Err(Left {
                route: Some(one.path),
                area: None,
                why: Why::Asked,
            });
        }
        let method = if method == Method::HEAD {
            &Method::GET
        } else {
            method
        };
        let relayed = self.relayed.iter().filter(|one| {
            one.method == *method
                && matches(one.path, path)
                && one
                    .asked
                    .is_none_or(|asked| asked.by(query, headers, self.sizes))
        });
        let mut left_for = None;
        for one in relayed {
            if one.asked.is_none() {
                return Err(self.elsewhere(method, path));
            }
            let is_unset = self.unset.contains(one);
            left_for = Some(if is_unset { Why::Setting } else { Why::Asked });
        }
        let serves = |route: &&Route| {
            let rule = route.owned.rule;
            rule.method == *method && matches(rule.path, path)
        };
        // A fixed segment is more specific than a parameter at the same place.
        let route = self.routes.iter().filter(serves);
        let route = route.min_by_key(|route| parameters(route.owned.rule.path));
        let Some(Route { owned, handed_back }) = route else {
            return Err(self.elsewhere(method, path));
        };
        match handed_back.or(left_for) {
            None => Ok(*owned),
            Some(why) => Err(Left {
                route: Some(owned.rule.path),
                area: None,
                why,
            }),
        }
    }

    /// A request no enabled context answers: whether another one of this build would. What a context lists as
    /// relayed is known without having a rule.
    fn elsewhere(&self, method: &Method, path: &str) -> Left {
        let others = self.others.iter().map(|context| context.mount);
        let rules = others.flat_map(|mount| mount.rules);
        let rules = rules.map(|rule| (&rule.method, rule.path, Why::NotEnabled));
        let all = self.others.iter().chain(&self.contexts);
        let listed = all.flat_map(|context| context.mount.relayed);
        let listed = listed.filter(|one| one.asked.is_none());
        let listed = listed.map(|one| (&one.method, one.path, Why::NoRule));
        let known = rules
            .chain(listed)
            .filter(|(of, template, _)| *of == method && matches(template, path))
            .min_by_key(|(_, template, _)| parameters(template));
        let route = known.map(|(_, template, _)| template);
        let route = route.or_else(|| unported::route_of(method, path));
        let area = || {
            let all = [self.contexts.as_slice(), self.others.as_slice()];
            all.iter().find_map(|of| unported::area_of(path, of))
        };
        Left {
            route,
            area: if route.is_none() { area() } else { None },
            why: known.map_or(Why::NoRule, |(_, _, why)| why),
        }
    }
}

/// Whether a segment of a path can be read in one way only. Escapes have to be those
/// `encodeURIComponent` writes. Such a segment holds a character no fixed segment of a route has,
/// so it can only be a parameter, to the TypeScript API too, which looks for a route after it has
/// decoded the path.
fn is_plain(segment: &str) -> bool {
    if !segment.contains('%') {
        return !matches!(segment, "" | "." | "..")
            && segment
                .bytes()
                .all(|byte| byte.is_ascii_graphic() && byte != b'\\');
    }
    coerce::decode_uri_component(segment).is_some_and(|text| {
        !text.contains(char::is_control)
            && coerce::encode_uri_component(&text).eq_ignore_ascii_case(segment)
    })
}

fn parameter(segment: &str) -> bool {
    segment.starts_with('{')
}

pub(crate) fn parameters(template: &str) -> usize {
    template
        .split('/')
        .filter(|segment| parameter(segment))
        .count()
}

pub(crate) fn matches(template: &str, path: &str) -> bool {
    let (mut wanted, mut given) = (template.split('/'), path.split('/'));
    loop {
        match (wanted.next(), given.next()) {
            (None, None) => return true,
            (Some(wanted), Some(_)) if wanted.starts_with("{*") => return true,
            (Some(wanted), Some(given)) if parameter(wanted) || wanted == given => {}
            _ => return false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_api_mounts::{Access, Asked, Refusals, Relayed, Waits};
    use corten::http::{HeaderName, HeaderValue};

    const fn rule(method: Method, path: &'static str) -> Rule {
        Rule {
            method,
            path,
            access: Access::SignedIn,
            refusals: Refusals {
                signed_out: None,
                forbidden: None,
            },
            waits: Waits::None,
        }
    }

    static LISTS: Context = Context {
        mount: &Mount {
            name: "lists",
            rules: &[
                rule(Method::GET, "/api/lists"),
                rule(Method::GET, "/api/lists/{listId}"),
                rule(Method::GET, "/api/lists/recent"),
                rule(Method::POST, "/api/lists/{listId}/lines"),
                rule(Method::DELETE, "/api/lists/{listId}/lines/{lineId}"),
                rule(Method::DELETE, "/api/lists/recent/lines/last"),
            ],
            relayed: &[
                Relayed {
                    method: Method::GET,
                    path: "/api/lists/forecast",
                    asked: None,
                },
                Relayed {
                    method: Method::GET,
                    path: "/api/lists/{listId}",
                    asked: Some(Asked::Query("live", "1")),
                },
                Relayed {
                    method: Method::GET,
                    path: "/api/lists/{listId}",
                    asked: Some(Asked::Header("x-after")),
                },
                Relayed {
                    method: Method::POST,
                    path: "/api/lists/{listId}/lines",
                    asked: Some(Asked::NoHeader("x-key")),
                },
                Relayed {
                    method: Method::POST,
                    path: "/api/lists/recent/lines",
                    asked: None,
                },
                Relayed {
                    method: Method::DELETE,
                    path: "/api/lists/recent/lines/{lineId}",
                    asked: None,
                },
            ],
            projections: &[],
        },
        reads: &[],
        settings: &[],
        answers: |_| unreachable!("nothing is answered here"),
    };
    static OTHER: Context = Context {
        mount: &Mount {
            name: "other",
            rules: &[
                rule(Method::POST, "/api/other"),
                rule(Method::GET, "/api/lists/forecast"),
            ],
            relayed: &[],
            projections: &[],
        },
        reads: &[],
        settings: &[],
        answers: |_| unreachable!("nothing is answered here"),
    };

    fn with(
        ownership: &Ownership,
        method: Method,
        path: &str,
        headers: &[&'static str],
    ) -> Option<&'static str> {
        let (path, query) = path
            .split_once('?')
            .map_or((path, None), |(path, query)| (path, Some(query)));
        let named = |name: &&'static str| {
            let name = HeaderName::from_static(name);
            (name, HeaderValue::from_static(""))
        };
        let headers = headers.iter().map(named).collect();
        let owned = ownership.route(&method, path, query, &headers);
        owned.map(|owned| owned.rule.path)
    }

    fn path(ownership: &Ownership, method: Method, path: &str) -> Option<&'static str> {
        with(ownership, method, path, &["x-key"])
    }

    #[test]
    fn nothing_is_native_until_a_context_is_named() {
        for enabled in ["", " ", " , "] {
            let ownership = Ownership::new(&[&LISTS, &OTHER], enabled, "").unwrap();
            assert!(ownership.contexts().is_empty());
            assert_eq!(path(&ownership, Method::GET, "/api/lists"), None);
        }
    }

    #[test]
    fn a_context_owns_its_listed_methods_and_paths_only() {
        let ownership = Ownership::new(&[&LISTS, &OTHER], "lists", "").unwrap();
        for (method, given, owned) in [
            (Method::GET, "/api/lists", "/api/lists"),
            (Method::HEAD, "/api/lists", "/api/lists"),
            (Method::GET, "/api/lists/svl_1", "/api/lists/{listId}"),
            (Method::GET, "/api/lists/recent", "/api/lists/recent"),
            (Method::GET, "/api/lists/a:b", "/api/lists/{listId}"),
            (Method::GET, "/api/lists/a%3Ab", "/api/lists/{listId}"),
            (Method::GET, "/api/lists/%c3%A9%2F", "/api/lists/{listId}"),
            (
                Method::POST,
                "/api/lists/svl_1/lines",
                "/api/lists/{listId}/lines",
            ),
        ] {
            assert_eq!(path(&ownership, method, given), Some(owned));
        }
        let owned = ownership.route(&Method::GET, "/api/lists", None, &HeaderMap::new());
        let owned = owned.unwrap();
        assert_eq!(owned.mount.name, "lists");
        for (method, unowned) in [
            (Method::POST, "/api/lists"),
            (Method::OPTIONS, "/api/lists"),
            (Method::HEAD, "/api/lists/svl_1/lines"),
            (Method::GET, "/api/lists/svl_1/lines"),
            (Method::GET, "/api/lists/svl_1/lines/more"),
            (Method::GET, "/api/listsx"),
            (Method::GET, "/api/Lists"),
            (Method::GET, "/api"),
            (Method::POST, "/api/other"),
        ] {
            assert_eq!(path(&ownership, method, unowned), None, "{unowned}");
        }
    }

    #[test]
    fn the_rest_of_a_path_has_at_least_one_part() {
        for (path, is_so) in [
            ("/files/a", true),
            ("/files/a/b/c", true),
            ("/files", false),
            ("/other/a", false),
        ] {
            assert_eq!(matches("/files/{*key}", path), is_so, "{path}");
        }
    }

    #[test]
    fn a_relayed_path_is_not_taken_by_the_parameter_beside_it() {
        let ownership = Ownership::new(&[&LISTS], "lists", "").unwrap();
        for (method, given, owned) in [
            (Method::GET, "/api/lists/forecast", None),
            (Method::HEAD, "/api/lists/forecast", None),
            (Method::POST, "/api/lists/recent/lines", None),
            (Method::DELETE, "/api/lists/recent/lines/7", None),
            // It wins over a rule that is more specific than itself.
            (Method::DELETE, "/api/lists/recent/lines/last", None),
            // Only the method and the whole path that are listed.
            (
                Method::GET,
                "/api/lists/forecasts",
                Some("/api/lists/{listId}"),
            ),
            (
                Method::GET,
                "/api/lists/Forecast",
                Some("/api/lists/{listId}"),
            ),
            (
                Method::POST,
                "/api/lists/forecast/lines",
                Some("/api/lists/{listId}/lines"),
            ),
            (
                Method::DELETE,
                "/api/lists/svl_1/lines/last",
                Some("/api/lists/{listId}/lines/{lineId}"),
            ),
        ] {
            assert_eq!(path(&ownership, method, given), owned, "{given}");
        }
        // It is no route of the context, so there is nothing to hand back.
        assert_eq!(
            Ownership::new(&[&LISTS], "lists", "GET /api/lists/forecast").unwrap_err(),
            OwnershipRefused::UnknownRoute("GET /api/lists/forecast".into())
        );
    }

    #[test]
    fn a_path_one_context_relays_is_answered_by_the_context_that_has_it() {
        let known: &[&'static Context] = &[&LISTS, &OTHER];
        let forecast = "/api/lists/forecast";
        for (enabled, except, owned) in [
            ("lists", "", None),
            ("other", "", Some(forecast)),
            ("lists,other", "", Some(forecast)),
            ("other,lists", "", Some(forecast)),
            // Handed back, it is not one of the lists either.
            ("lists,other", "GET /api/lists/forecast", None),
        ] {
            let ownership = Ownership::new(known, enabled, except).unwrap();
            for method in [Method::GET, Method::HEAD] {
                let taken = ownership.route(&method, forecast, None, &HeaderMap::new());
                let names = taken.map(|taken| (taken.mount.name, taken.rule.path));
                assert_eq!(
                    names,
                    owned.map(|path| ("other", path)),
                    "{enabled} {except}"
                );
            }
        }
        // What a context relays of its own routes stays relayed.
        let ownership = Ownership::new(known, "lists,other", "").unwrap();
        assert_eq!(
            path(&ownership, Method::GET, "/api/lists/svl_1?live=1"),
            None
        );
        assert_eq!(
            path(&ownership, Method::POST, "/api/lists/recent/lines"),
            None
        );
    }

    #[test]
    fn a_question_the_context_does_not_answer_is_relayed() {
        let ownership = Ownership::new(&[&LISTS], "lists", "").unwrap();
        let one = Some("/api/lists/{listId}");
        for (given, owned) in [
            ("/api/lists/svl_1?live=1", None),
            ("/api/lists/svl_1?a=b&live=%31", None),
            ("/api/lists/svl_1", one),
            ("/api/lists/svl_1?live", one),
            ("/api/lists/svl_1?live=0&live=1", one),
            ("/api/lists/svl_1?alive=1", one),
            ("/api/lists?live=1", Some("/api/lists")),
        ] {
            assert_eq!(path(&ownership, Method::GET, given), owned, "{given}");
            assert_eq!(path(&ownership, Method::HEAD, given), owned, "{given}");
        }
        let line = "/api/lists/svl_1/lines?live=1";
        assert!(path(&ownership, Method::POST, line).is_some());
    }

    #[test]
    fn a_header_that_is_there_or_missing_decides_who_answers() {
        let ownership = Ownership::new(&[&LISTS], "lists", "").unwrap();
        let (one, lines) = ("/api/lists/{listId}", "/api/lists/{listId}/lines");
        for (method, given, headers, owned) in [
            (Method::GET, "/api/lists/svl_1", &[][..], Some(one)),
            (Method::GET, "/api/lists/svl_1", &["x-key"], Some(one)),
            (Method::GET, "/api/lists/svl_1", &["x-after"], None),
            (Method::HEAD, "/api/lists/svl_1", &["x-after"], None),
            (Method::GET, "/api/lists", &["x-after"], Some("/api/lists")),
            (Method::POST, "/api/lists/svl_1/lines", &[], None),
            (Method::POST, "/api/lists/svl_1/lines", &["x-after"], None),
            (
                Method::POST,
                "/api/lists/svl_1/lines",
                &["x-after", "x-key"],
                Some(lines),
            ),
        ] {
            assert_eq!(
                with(&ownership, method, given, headers),
                owned,
                "{given} {headers:?}"
            );
        }
    }

    #[test]
    fn what_is_left_says_which_route_it_is_and_why() {
        let except = "GET /api/lists/recent, lists:writes";
        let mut ownership = Ownership::new(&[&LISTS, &OTHER], "lists", except).unwrap();
        assert!(ownership.hand_back(&Method::GET, "/api/lists"));
        let (one, lines) = ("/api/lists/{listId}", "/api/lists/{listId}/lines");
        for (method, asked, route, why) in [
            (Method::GET, "/api/lists/", None, Why::UnclearPath),
            (Method::GET, "api/lists", None, Why::UnclearPath),
            (Method::GET, "/api/orders/ord_1", None, Why::NoRule),
            // Only the beginning of this one is known.
            (Method::PUT, "/api/lists/svl_1", None, Why::NoRule),
            (
                Method::POST,
                "/api/other",
                Some("/api/other"),
                Why::NotEnabled,
            ),
            (Method::GET, "/api/lists", Some("/api/lists"), Why::Setting),
            (Method::HEAD, "/api/lists", Some("/api/lists"), Why::Setting),
            (
                Method::GET,
                "/api/lists/svl_1?live=1",
                Some(one),
                Why::Asked,
            ),
            // What another context of this build would answer, and what none would.
            (
                Method::GET,
                "/api/lists/forecast",
                Some("/api/lists/forecast"),
                Why::NotEnabled,
            ),
            (
                Method::DELETE,
                "/api/lists/recent/lines/7",
                Some("/api/lists/recent/lines/{lineId}"),
                Why::NoRule,
            ),
            // Configuration comes before what the request asks: this one has no `x-key`.
            (
                Method::POST,
                "/api/lists/svl_1/lines",
                Some(lines),
                Why::Excepted,
            ),
            (
                Method::GET,
                "/api/lists/recent",
                Some("/api/lists/recent"),
                Why::Excepted,
            ),
        ] {
            let (path, query) = asked
                .split_once('?')
                .map_or((asked, None), |(path, query)| (path, Some(query)));
            let left = ownership.decide(&method, path, query, &HeaderMap::new());
            let area = (route.is_none() && asked == "/api/lists/svl_1").then_some("/api/lists");
            assert_eq!(
                left.unwrap_err(),
                Left { route, area, why },
                "{method} {asked}"
            );
        }
        // A setting would have it answered here.
        let mut ownership = Ownership::new(&[&LISTS], "lists", "").unwrap();
        ownership.lacks_setting(&LISTS.mount.relayed[1]);
        let left = ownership.decide(
            &Method::GET,
            "/api/lists/svl_1",
            Some("live=1"),
            &HeaderMap::new(),
        );
        let (route, why) = (Some(one), Why::Setting);
        let area = None;
        assert_eq!(left.unwrap_err(), Left { route, area, why });
        // Nothing is enabled, so everything this build has is known to be left.
        let relay = Ownership::new(&[&LISTS, &OTHER], "", "").unwrap();
        let left = relay.decide(&Method::GET, "/api/lists/svl_1", None, &HeaderMap::new());
        let why = Why::NotEnabled;
        assert_eq!(
            left.unwrap_err(),
            Left {
                route: Some(one),
                area,
                why
            }
        );
    }

    /// An entry that no rule would answer for says nothing, so it is a mistake.
    #[test]
    fn a_known_context_relays_only_what_its_rules_would_take() {
        for context in crate::CONTEXTS {
            let Mount { rules, relayed, .. } = context.mount;
            for Relayed {
                method,
                path,
                asked,
            } in *relayed
            {
                let is_head = *method == Method::HEAD;
                let of = if is_head { &Method::GET } else { method };
                let mut same = rules.iter().filter(|rule| rule.method == *of);
                assert!(
                    same.clone().any(|rule| matches(rule.path, path)),
                    "{method} {path}"
                );
                assert!(
                    is_head || asked.is_some() || same.all(|rule| rule.path != *path),
                    "{method} {path}"
                );
                if let Some(Asked::Header(name) | Asked::NoHeader(name)) = asked {
                    assert!(name.parse::<HeaderName>().is_ok(), "{name}");
                }
            }
        }
    }

    #[test]
    fn a_path_two_servers_could_read_differently_is_never_native() {
        let ownership = Ownership::new(&[&LISTS], "lists", "").unwrap();
        for odd in [
            "/api/lists/",
            "//api/lists",
            "/api//lists",
            "/api/lists/%73vl_1",
            "/api/lists/rec%65nt",
            "/api/lists/a:b%3A",
            "/api/lists/%2E",
            "/api/lists/%2e%2e",
            "/api/lists/a%00",
            "/api/lists/a%0D",
            "/api/lists/%ff",
            "/api/lists/%3",
            "/api/list%73",
            "/api/lists/a\\b",
            "/api/lists/.",
            "/api/lists/..",
            "/api/x/../lists",
            "/api/lists/a b",
            "/api/lists/\u{e9}",
            "api/lists",
            "",
        ] {
            assert_eq!(path(&ownership, Method::GET, odd), None, "{odd:?}");
        }
    }

    #[test]
    fn one_route_can_be_handed_back_with_its_head() {
        let ownership = Ownership::new(
            &[&LISTS],
            "lists",
            "GET /api/lists/{listId}, POST /api/lists/{listId}/lines",
        )
        .unwrap();
        for (method, given, owned) in [
            (Method::GET, "/api/lists/svl_1", None),
            (Method::HEAD, "/api/lists/svl_1", None),
            (Method::POST, "/api/lists/svl_1/lines", None),
            (Method::GET, "/api/lists/recent", Some("/api/lists/recent")),
        ] {
            assert_eq!(path(&ownership, method, given), owned);
        }
        // A broader route that is still native does not answer for the one handed back.
        let ownership = Ownership::new(&[&LISTS], "lists", "GET /api/lists/recent").unwrap();
        assert_eq!(path(&ownership, Method::GET, "/api/lists/recent"), None);
        assert_eq!(
            path(&ownership, Method::GET, "/api/lists/svl_1"),
            Some("/api/lists/{listId}")
        );
    }

    #[test]
    fn all_writes_of_a_context_can_be_handed_back() {
        let known: &[&'static Context] = &[&LISTS, &OTHER];
        for except in [
            "lists:writes",
            // What is named besides is handed back too, whichever comes first.
            "lists:writes, DELETE /api/lists/{listId}/lines/{lineId}",
            "DELETE /api/lists/{listId}/lines/{lineId},lists:writes",
        ] {
            let ownership = Ownership::new(known, "lists,other", except).unwrap();
            for (method, given, owned) in [
                (Method::POST, "/api/lists/svl_1/lines", None),
                (Method::DELETE, "/api/lists/svl_1/lines/7", None),
                (Method::GET, "/api/lists", Some("/api/lists")),
                (Method::HEAD, "/api/lists", Some("/api/lists")),
                (Method::GET, "/api/lists/svl_1", Some("/api/lists/{listId}")),
                // Another context keeps its own.
                (Method::POST, "/api/other", Some("/api/other")),
            ] {
                assert_eq!(path(&ownership, method, given), owned, "{except} {given}");
            }
        }
        let both = "lists:writes,GET /api/lists";
        let ownership = Ownership::new(known, "lists", both).unwrap();
        assert_eq!(path(&ownership, Method::GET, "/api/lists"), None);
        for (except, refused) in [
            (
                "list:writes",
                OwnershipRefused::UnknownWrites("list".into()),
            ),
            (":writes", OwnershipRefused::UnknownWrites("".into())),
            // Known, but not enabled here.
            (
                "other:writes",
                OwnershipRefused::UnknownWrites("other".into()),
            ),
            (
                "lists:writes,lists:writes",
                OwnershipRefused::RepeatedContext("lists".into()),
            ),
            ("lists", OwnershipRefused::UnknownRoute("lists".into())),
            (
                "lists:reads",
                OwnershipRefused::UnknownRoute("lists:reads".into()),
            ),
        ] {
            assert_eq!(
                Ownership::new(known, "lists", except).unwrap_err(),
                refused,
                "{except}"
            );
        }
    }

    #[test]
    fn a_setting_that_names_nothing_is_refused_rather_than_ignored() {
        let refused = |enabled: &str, except: &str| {
            Ownership::new(&[&LISTS, &OTHER], enabled, except).unwrap_err()
        };
        assert_eq!(
            refused("list", ""),
            OwnershipRefused::UnknownContext("list".into())
        );
        assert_eq!(
            refused("lists,lists", ""),
            OwnershipRefused::RepeatedContext("lists".into())
        );
        for route in [
            "GET /api/list",
            "PUT /api/lists",
            "get /api/lists",
            "/api/lists",
            "POST /api/other",
        ] {
            assert_eq!(
                refused("lists", route),
                OwnershipRefused::UnknownRoute(route.into())
            );
        }
        // The same exception twice has nothing left to hand back the second time.
        assert_eq!(
            refused("lists", "GET /api/lists,GET /api/lists"),
            OwnershipRefused::UnknownRoute("GET /api/lists".into())
        );
    }
}
