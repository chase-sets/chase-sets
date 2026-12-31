//! The pages of the admin site somebody can sign in for with the company's own login, and whom each is open to:
//! `support/social-login-support/admin-destination.ts` and `legacy-admin-destination.ts`. A page that is read back
//! from where it was kept is checked as if somebody else had written it.

use chase_sets_api_mounts::coerce;
use chase_sets_auth_request_actor::role_permissions;
use serde_json::{Value, json};
use url::Url;

/// `PATH_VALIDATION_ORIGIN`. Nothing is ever asked of it.
const ORIGIN: &str = "https://auth.chasesets.invalid";

/// Whom a page is open to: a role with one of these permissions. `root` is for the platform's administrators.
const POLICIES: &[(&str, &[&str])] = &[
    ("root", &[]),
    (
        "access",
        &["accounts.view", "memberships.view", "security.manage"],
    ),
    ("security", &["security.manage"]),
    ("memberships", &["memberships.view"]),
    ("catalog", &["catalog.view"]),
    ("growth", &["google-shopping.view", "public-presence.view"]),
    ("shopping", &["google-shopping.view"]),
    ("presence", &["public-presence.view"]),
    (
        "commerce",
        &["commercial-terms.view", "postage-policies.view"],
    ),
    ("terms", &["commercial-terms.view"]),
    ("postage", &["postage-policies.view"]),
    ("returns", &["return-intake.view"]),
    ("recovered", &["recovered-inventory.view"]),
    ("payouts", &["payouts.reconcile", "payouts.platform.view"]),
    ("wallets", &["wallet-adjustments.view"]),
    (
        "support",
        &["support.platform.manage", "platform-feedback.view"],
    ),
    ("requests", &["support.platform.manage"]),
    ("referenceLookup", &["support.platform.manage"]),
    ("reported", &["reported-content.view"]),
    ("feedback", &["platform-feedback.view"]),
    ("feedbackAttention", &["support.platform.view"]),
    ("projections", &["projection-operations.view"]),
    ("providers", &["provider-connections.view"]),
    ("listingEvidence", &["listing-evidence-policy.view"]),
    ("policy", &["platform-policy.view"]),
    ("insights", &["insights-dashboards.view"]),
];

/// The site a page is of. The last is the sign-in that the two others will replace.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Site {
    Web,
    Pilot,
    Legacy,
}

use Site::{Pilot, Web};

/// The pages, the policy of each, and the site where only one has it. In a path `a|b` is either, `*` is any one
/// segment, and `*?` at the end one or none.
const PAGES: &[(&str, &str, Option<Site>)] = &[
    ("/access", "access", None),
    ("/access/accounts/*?", "root", None),
    ("/access/users|api-keys|sessions/*?", "security", None),
    ("/access/memberships|invitations/*?", "memberships", None),
    ("/catalog", "catalog", None),
    (
        "/catalog/blueprints|catalog-items|categories|components|dimensions|display-templates|fields|reference-types|reference-records|scope-coverage|scopes/*?",
        "catalog",
        None,
    ),
    ("/catalog/providers|source-observations/*", "catalog", None),
    ("/catalog/integrations", "catalog", None),
    (
        "/catalog/integrations/governance|settings|health",
        "catalog",
        None,
    ),
    (
        "/catalog/integrations/observation-evidence/*",
        "catalog",
        Some(Web),
    ),
    ("/catalog/integrations/evidence/*", "catalog", Some(Pilot)),
    (
        "/catalog/integrations/import-preview",
        "catalog",
        Some(Pilot),
    ),
    ("/catalog/scopes/attention/review", "catalog", Some(Pilot)),
    (
        "/catalog/blueprints/*/field-rules|dimension-rules|product-resolution-rules",
        "catalog",
        Some(Pilot),
    ),
    (
        "/catalog/catalog-items/*/publish|fields|contents",
        "catalog",
        Some(Pilot),
    ),
    ("/catalog/dimensions/*/options/*", "catalog", Some(Pilot)),
    ("/catalog/reference-records/*/edit", "catalog", Some(Pilot)),
    ("/growth", "growth", None),
    ("/growth/google-shopping", "shopping", None),
    (
        "/growth/waitlist|promo-bar|campaign-analytics",
        "presence",
        None,
    ),
    ("/commerce", "commerce", None),
    ("/commerce/terms", "terms", None),
    ("/commerce/terms/schedules|agreements/*?", "terms", None),
    ("/commerce/terms/accounts/*/agreements/new", "terms", None),
    ("/commerce/postage-policies/*?", "postage", None),
    ("/commerce/return-intake", "returns", None),
    ("/commerce/recovered-items", "recovered", None),
    ("/commerce/money-health|payout-operations", "payouts", None),
    ("/commerce/wallet-workbench/*", "wallets", None),
    ("/support", "support", None),
    ("/support/requests/*?", "requests", None),
    ("/support/ebay-account-deletion", "requests", None),
    ("/support/reference-lookup", "referenceLookup", None),
    ("/support/reported-content", "reported", None),
    ("/support/reported-content/*/*", "reported", None),
    ("/support/risk-alerts/*?", "reported", None),
    ("/support/platform-feedback/*?", "feedback", None),
    ("/support/csat", "feedback", None),
    (
        "/support/customer-feedback/attention",
        "feedbackAttention",
        None,
    ),
    ("/platform", "projections", None),
    (
        "/platform/operations-attention|projections",
        "projections",
        None,
    ),
    ("/platform/projections/reference", "projections", None),
    ("/platform/provider-connections", "providers", None),
    ("/platform/listing-evidence-policy", "listingEvidence", None),
    ("/platform/policy-console/*?", "policy", None),
    (
        "/platform/insights/ops-dashboard|offer-economics",
        "insights",
        None,
    ),
];

/// What the pilot answers at a path that looks like one of a page.
const NO_PAGES: &[&str] = &[
    "/catalog/dimensions|fields|categories|components|blueprints|display-templates|reference-types|reference-records|catalog-items/live",
    "/catalog/jobs/*/live",
    "/catalog/dimensions/*/options/order",
    "/platform/projections|operations-attention/live",
    "/commerce/payout-operations/live",
    "/growth/google-shopping/live",
    "/growth/waitlist/export",
    "/support/platform-feedback/export",
    "/support/requests/*/attachments/*",
];

/// `sectionPermissions`: one path each.
const SECTIONS: &[(&str, &[&str])] = &[
    (
        "/",
        &[
            "accounts.view",
            "memberships.view",
            "security.manage",
            "catalog.view",
            "commercial-terms.view",
            "postage-policies.view",
            "google-shopping.view",
            "public-presence.view",
            "support.platform.manage",
            "platform-feedback.view",
        ],
    ),
    (
        "/access",
        &["accounts.view", "memberships.view", "security.manage"],
    ),
    ("/growth", &["google-shopping.view", "public-presence.view"]),
    (
        "/commerce",
        &["commercial-terms.view", "postage-policies.view"],
    ),
    (
        "/support",
        &["support.platform.manage", "platform-feedback.view"],
    ),
    ("/platform", &["projection-operations.view"]),
];

/// `routePermissions`: a path and all below it. What none names is for whoever may see the account.
const BRANCHES: &[(&str, &[&str])] = &[
    ("/access/users", &["security.manage"]),
    ("/access/api-keys", &["security.manage"]),
    ("/access/sessions", &["security.manage"]),
    ("/access/memberships", &["memberships.view"]),
    ("/access/invitations", &["memberships.view"]),
    ("/catalog", &["catalog.view"]),
    ("/growth/google-shopping", &["google-shopping.view"]),
    ("/growth/waitlist", &["public-presence.view"]),
    ("/growth/promo-bar", &["public-presence.view"]),
    ("/commerce/terms", &["commercial-terms.view"]),
    ("/commerce/postage-policies", &["postage-policies.view"]),
    ("/support/requests", &["support.platform.manage"]),
    ("/support/platform-feedback", &["platform-feedback.view"]),
    ("/platform", &["projection-operations.view"]),
];

/// A page, and whom it is open to.
#[derive(Debug)]
pub struct Destination {
    pub return_to: String,
    site: Site,
    policy: &'static str,
}

impl Destination {
    /// `resolveAdminSocialDestination` and `resolveLegacyAdminSocialDestination`: the page somebody asks for, or the
    /// start of the site where there is no such page.
    pub fn asked(hint: Option<&str>, site: Site) -> Self {
        let hinted = hint.and_then(|hint| Some((hint, within(hint)?)));
        let (return_to, policy) = match (hinted, site) {
            (hinted, Site::Legacy) => (hinted.map(|(hint, _)| hint.to_owned()), "legacy"),
            (Some((hint, url)), site) => match known(hint, &url, site) {
                Some((policy, page)) => (Some(page), policy),
                None => (None, "root"),
            },
            (None, _) => (None, "root"),
        };
        Self {
            return_to: return_to.unwrap_or_else(|| "/".into()),
            site,
            policy,
        }
    }

    /// As it is kept until somebody comes back.
    pub fn kept(&self) -> Value {
        let surface = match self.site {
            Site::Web => "web",
            Site::Pilot => "pilot",
            Site::Legacy => "legacy",
        };
        json!({ "returnTo": self.return_to, "policy": self.policy, "surface": surface })
    }

    /// `readAdminSocialDestination`: none unless it says of the page what would be said of it now.
    pub fn read(kept: &Value) -> Option<Self> {
        let return_to = kept["returnTo"].as_str()?;
        let policy = kept["policy"].as_str()?;
        let url = within(return_to)?;
        let site = match kept["surface"].as_str()? {
            "legacy" if policy == "legacy" => Site::Legacy,
            "web" => Site::Web,
            "pilot" => Site::Pilot,
            _ => return None,
        };
        let policy = match site {
            Site::Legacy => "legacy",
            site => found(return_to, &url, site).filter(|found| *found == policy)?,
        };
        Some(Self {
            return_to: return_to.to_owned(),
            site,
            policy,
        })
    }

    /// Whether the sign-in counts as one made for the admin site.
    pub fn is_workspace(&self) -> bool {
        self.site != Site::Legacy
    }

    pub fn is_pilot(&self) -> bool {
        self.site == Site::Pilot
    }

    /// `canReachAdminSocialDestination`
    pub fn is_open_to(&self, role: &str) -> bool {
        let wanted = match (self.site, self.policy) {
            (Site::Legacy, _) => within(&self.return_to).map(|url| legacy(url.path())),
            (_, "root") => return role == "platform-admin",
            (_, policy) => of(POLICIES, policy),
        };
        let held = role_permissions(role);
        wanted.is_some_and(|wanted| wanted.iter().any(|one| held.contains(one)))
    }
}

/// `canReachLegacyAdminSocialDestination`
fn legacy(path: &str) -> &'static [&'static str] {
    let below = |branch: &str| {
        let rest = path.strip_prefix(branch);
        rest.is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
    };
    let branch = || BRANCHES.iter().find(|(branch, _)| below(branch));
    of(SECTIONS, path)
        .or_else(|| branch().map(|(_, permissions)| *permissions))
        .unwrap_or(&["accounts.view"])
}

fn of(
    table: &'static [(&'static str, &'static [&'static str])],
    name: &str,
) -> Option<&'static [&'static str]> {
    let mut table = table.iter();
    table.find(|(is, _)| *is == name).map(|(_, wanted)| *wanted)
}

/// `getSafeSameSitePath`: the address of a path of this site.
pub fn within(path: &str) -> Option<Url> {
    let is_plain = !path.contains(|it: char| it == '\\' || it.is_ascii_control());
    if !is_plain || !path.starts_with('/') || path.starts_with("//") {
        return None;
    }
    let origin = Url::parse(ORIGIN).ok()?;
    let url = origin.join(path).ok()?;
    (url.origin() == origin.origin()).then_some(url)
}

/// The policy that `resolveAdminSocialDestination` finds for a page, if it would lead there. What it does not
/// know it leads to the start of the site, whose policy is `root`.
fn found(return_to: &str, url: &Url, site: Site) -> Option<&'static str> {
    match known(return_to, url, site) {
        Some((policy, page)) => (page == return_to).then_some(policy),
        None => (return_to == "/").then_some("root"),
    }
}

/// The policy of a page that there is, and its address as it is kept.
fn known(return_to: &str, url: &Url, site: Site) -> Option<(&'static str, String)> {
    let path = url.path();
    let page = path.strip_suffix('/').unwrap_or(path);
    let is_split = has_escape(path, |byte| matches!(byte, b'/' | b'\\'));
    if is_split || (site == Site::Pilot && !is_landing(return_to, path, page)) {
        return None;
    }
    let mut pages = PAGES.iter();
    let (_, policy, _) = pages
        .find(|(pattern, _, only)| only.is_none_or(|only| only == site) && fits(pattern, page))?;
    let written = |mark: char, part: Option<&str>| match part {
        Some(part) if !part.is_empty() => format!("{mark}{part}"),
        _ => String::new(),
    };
    let [query, fragment] = [written('?', url.query()), written('#', url.fragment())];
    let page = match site {
        Site::Pilot => return_to.to_owned(),
        _ => format!("{path}{query}{fragment}"),
    };
    Some((policy, page))
}

/// `isPilotLandingHint`
fn is_landing(return_to: &str, path: &str, page: &str) -> bool {
    let is_plain = return_to
        .bytes()
        .all(|byte| byte.is_ascii_graphic() && byte != b'#');
    let is_escaped = |rest: &str| {
        let digits = rest.as_bytes().get(..2);
        digits.is_some_and(|digits| digits.iter().all(u8::is_ascii_hexdigit))
    };
    if !is_plain
        || !return_to.split('%').skip(1).all(is_escaped)
        || has_escape(return_to, |byte| {
            byte < 0x20 || matches!(byte, b'\\' | 0x7f)
        })
        || return_to.split('?').next() != Some(path)
    {
        return false;
    }
    let decoded = coerce::decode_uri_component(page);
    decoded.is_some_and(|page| !NO_PAGES.iter().any(|pattern| fits(pattern, &page)))
}

/// Whether one of the escapes in a text stands for such a byte.
fn has_escape(text: &str, is_such: impl Fn(u8) -> bool) -> bool {
    let mut escapes = text.split('%').skip(1);
    escapes.any(|rest| {
        let byte = rest
            .get(..2)
            .filter(|it| it.bytes().all(|it| it.is_ascii_hexdigit()));
        let byte = byte.and_then(|digits| u8::from_str_radix(digits, 16).ok());
        byte.is_some_and(&is_such)
    })
}

fn fits(pattern: &str, path: &str) -> bool {
    let given: Vec<&str> = path.split('/').collect();
    let mut wanted: Vec<&str> = pattern.split('/').collect();
    if pattern.ends_with("*?") && given.len() + 1 == wanted.len() {
        wanted.pop();
    }
    wanted.len() == given.len()
        && wanted
            .iter()
            .zip(given)
            .all(|(wanted, given)| match *wanted {
                "*" | "*?" => !given.is_empty(),
                wanted => wanted.split('|').any(|one| one == given),
            })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn read(return_to: &str, policy: &str, site: &str) -> Option<Destination> {
        Destination::read(&json!({ "returnTo": return_to, "policy": policy, "surface": site }))
    }

    #[test]
    fn a_page_is_read_with_the_policy_it_has() {
        for (page, policy) in [
            ("/", "root"),
            ("/access", "access"),
            ("/access/", "access"),
            ("/access/accounts", "root"),
            ("/access/accounts/acc_1?tab=x", "root"),
            ("/access/api-keys/key_1", "security"),
            ("/catalog/scopes", "catalog"),
            ("/catalog/providers/tcg", "catalog"),
            ("/commerce/terms/accounts/acc_1/agreements/new", "terms"),
            ("/support/reported-content/listing/lst_1", "reported"),
            ("/platform/projections/reference", "projections"),
            ("/platform/policy-console/key", "policy"),
        ] {
            for site in ["web", "pilot"] {
                let found = read(page, policy, site).unwrap_or_else(|| panic!("{site} {page}"));
                assert_eq!((found.policy, found.is_workspace()), (policy, true));
                assert_eq!(found.return_to, page);
                assert!(read(page, "insights", site).is_none(), "{site} {page}");
            }
        }
    }

    #[test]
    fn a_page_that_is_asked_for_is_kept_as_it_is_read_back() {
        let kept = |hint: Option<&str>, site: Site| {
            let kept = Destination::asked(hint, site).kept();
            let read = Destination::read(&kept).unwrap_or_else(|| panic!("{hint:?}"));
            assert_eq!(read.kept(), kept, "{hint:?}");
            ["returnTo", "policy", "surface"].map(|name| kept[name].as_str().unwrap().to_owned())
        };
        for (hint, site, told) in [
            (
                "/access/users/usr_1?a=b",
                Web,
                ["/access/users/usr_1?a=b", "security", "web"],
            ),
            // The new pages are kept as they were asked for, and the others as a browser would write them.
            (
                "/access/./users#x",
                Web,
                ["/access/users#x", "security", "web"],
            ),
            ("/access/./users", Pilot, ["/", "root", "pilot"]),
            ("/access/users#x", Pilot, ["/", "root", "pilot"]),
            ("/access/users?", Web, ["/access/users", "security", "web"]),
            (
                "/access/users?",
                Pilot,
                ["/access/users?", "security", "pilot"],
            ),
            ("/catalog/jobs/job_1/live", Pilot, ["/", "root", "pilot"]),
            ("/nowhere", Web, ["/", "root", "web"]),
            ("//elsewhere.test/access", Pilot, ["/", "root", "pilot"]),
            ("/nowhere", Site::Legacy, ["/nowhere", "legacy", "legacy"]),
            ("//elsewhere.test", Site::Legacy, ["/", "legacy", "legacy"]),
        ] {
            assert_eq!(kept(Some(hint), site), told, "{hint}");
        }
        assert_eq!(kept(None, Web), ["/", "root", "web"]);
    }

    #[test]
    fn a_page_that_is_none_is_refused() {
        for (page, policy) in [
            ("/access/accounts/acc_1/more", "root"),
            ("/catalog/providers", "catalog"),
            ("/support/reported-content/listing", "reported"),
            ("/access//", "access"),
            ("/access/users/%2f", "security"),
            ("/access/users/%5C", "security"),
            ("/nowhere", "root"),
            ("//elsewhere.test/access", "access"),
            ("/\\elsewhere.test", "root"),
            ("/access\n", "access"),
            ("https://elsewhere.test/access", "access"),
            ("access", "access"),
            ("", "root"),
            ("/access/../support", "support"),
        ] {
            for site in ["web", "pilot"] {
                assert!(read(page, policy, site).is_none(), "{site} {page:?}");
            }
        }
        for kept in [
            json!(null),
            json!([]),
            json!("/"),
            json!({ "returnTo": "/", "policy": "root" }),
            json!({ "returnTo": "/", "policy": "root", "surface": "other" }),
            json!({ "returnTo": "/", "policy": "root", "surface": "legacy" }),
            json!({ "returnTo": 1, "policy": "root", "surface": "web" }),
            json!({ "returnTo": "/", "surface": "web" }),
        ] {
            assert!(Destination::read(&kept).is_none(), "{kept}");
        }
    }

    #[test]
    fn the_two_sites_do_not_have_the_same_pages() {
        for (page, on_web, on_pilot) in [
            (
                "/catalog/integrations/observation-evidence/evi_1",
                true,
                false,
            ),
            ("/catalog/integrations/evidence/evi_1", false, true),
            ("/catalog/dimensions/dim_1/options/opt_1", false, true),
            // Not a page of the pilot, though it looks like one.
            ("/catalog/fields/live", true, false),
            ("/catalog/fields/l%69ve", true, false),
            ("/catalog/dimensions/dim_1/options/order", false, false),
            ("/catalog#top", true, false),
            ("/catalog?q=%zz", true, false),
            ("/catalog?q=%5c", true, false),
            ("/catalog?q=\u{e9}", false, false),
        ] {
            assert_eq!(read(page, "catalog", "web").is_some(), on_web, "{page}");
            assert_eq!(read(page, "catalog", "pilot").is_some(), on_pilot, "{page}");
        }
    }

    #[test]
    fn a_page_is_open_to_the_roles_with_its_permission() {
        let is_open = |page: &str, policy: &str, site: &str, role: &str| {
            read(page, policy, site).unwrap().is_open_to(role)
        };
        assert!(is_open("/", "root", "web", "platform-admin"));
        assert!(!is_open("/", "root", "web", "owner"));
        assert!(is_open("/access", "access", "pilot", "owner"));
        assert!(is_open("/support", "support", "pilot", "platform-admin"));
        assert!(!is_open("/support", "support", "pilot", "owner"));
        assert!(!is_open("/access", "access", "web", "nobody"));
        for (page, for_owner) in [
            ("/", true),
            ("/access", true),
            ("/access/users/usr_1", true),
            ("/catalogue", true),
            ("/support/requests", false),
            ("/platform/projections", false),
            ("/nowhere?x=1", true),
        ] {
            assert!(!read(page, "legacy", "legacy").unwrap().is_workspace());
            assert_eq!(
                is_open(page, "legacy", "legacy", "owner"),
                for_owner,
                "{page}"
            );
        }
        assert!(!is_open("/nowhere", "legacy", "legacy", "nobody"));
    }
}
