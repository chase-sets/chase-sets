//! The screen's views. Each component's stylesheet (and the sheet's script) is next to it in
//! `views/`; `static/style.css` has the element defaults and the shell's frame.
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use corten::{
    Component,
    http::{StatusCode, Uri},
    prelude::*,
};

use crate::{
    api::PackagePlan,
    app::{Screen, url},
    auth::Viewer,
    form::{ActivateInput, CloneInput, PolicyInput, RetireInput, default_payload},
    text::{Msg, Pilot, SiteMsg},
};
use corten_ui::{Toast, Toaster};
use platform::{
    theme,
    ui::{
        badge::Badge,
        button::{Button, ButtonSize, ButtonVariant},
        recovery_state::RecoveryState,
        toasts::Toasts,
    },
};

mod admin_nav;
mod index_page;
mod lifecycle;
mod live_status;
mod pager;
mod policy_fields;
mod policy_sheet;
mod policy_table;
mod record_id;
mod sign_in_page;
pub mod small;
mod status_badge;
mod table_sheet;

pub use admin_nav::{AdminNav, SectionNav, SectionNavId, section_label};
pub use index_page::{HomeSection, IndexPage};
pub use lifecycle::{ActivateForm, CloneForm, Lifecycle, RetireForm};
pub use live_status::{LiveStatus, LiveWords};
pub use pager::Pager;
pub use platform::section::{Banner, PageHeader, Section};
pub use policy_fields::{CreateForm, FlagsNoLongerOffered, PolicyFields, ReviseForm};
pub use policy_sheet::{PolicySheet, PreviewResult};
pub use policy_table::{Pagination, PolicyTable};
pub use record_id::{RecordId, RecordIdText, text_key};
pub use sign_in_page::{AccountSelectPage, MagicLinkFailed, SignInPage};
pub use status_badge::{StatusBadge, toned, toned_by_name};
pub use table_sheet::{SheetRows, TableSheet};

/// The components every page renders (the frame and the shared parts), tokens first: their
/// stylesheets are `components.css`. The kit's `NavBar` is the top bar's, before `AdminNav`'s own rules,
/// and its `Table`, on this app's `TableSheet`, is every area's lists' (one stylesheet, so no area links another's), as its `Stats`
/// is every dashboard's counts, its `Stack` most screens' columns, its `VisuallyHidden` every table's hidden caption, and its `Icon`
/// in an `InputGroup` a search field's glyph (`platform::search`), its `Sheet` the Sections sheet and
/// every area's side sheets, and corten-ui's `MenuButton` the account menu. The layout's
/// toaster is the kit's `Toasts` around corten-ui's `Toaster`. The home's (`IndexPage`) is here
/// because no area can be at `/`, and the error page's (`RecoveryState`, its `Button` and mark)
/// because any address can fail; the offline page draws it too. Its `Badge` is every area's statuses and tags (`toned`), and
/// `Chip` its lists' status filters, and `EmptyState` what a list says with nothing in it.
pub const COMPONENTS: &[Component] = &[
    theme::TOKENS,
    platform::ui::motion::Motion,
    platform::ui::motion::page::COMPONENT,
    platform::ui::appearance::AppearanceSheet,
    platform::ui::appearance::handlers::COMPONENT,
    platform::numeric_value::NumericValue,
    platform::heading::PageTitle,
    theme::PageCanvas,
    platform::ui::nav_bar::NavBar,
    platform::ui::table::Table,
    TableSheet,
    pager::Pager,
    platform::ui::stats::Stats,
    platform::ui::stack::Stack,
    platform::ui::visually_hidden::VisuallyHidden,
    platform::ui::icon::Icon,
    platform::ui::missing_picture::MissingPicture,
    platform::ui::missing_picture::lost::COMPONENT,
    platform::ui::input_group::InputGroup,
    platform::ui::sheet::Sheet,
    platform::brand_mark::BrandMark,
    Button,
    Badge,
    platform::ui::chip::Chip,
    platform::ui::alert::Alert,
    platform::callout::Callout,
    platform::ui::empty_state::EmptyState,
    RecoveryState,
    platform::search::SearchBox,
    corten_ui::MenuButton,
    Frame,
    AdminNav,
    SectionNav,
    Section,
    IndexPage,
    Toasts,
    Toaster,
];

/// Signing in (`/access/sign-in`, its magic link and account selection): the page's stylesheet and the
/// passkey step's script.
pub const SIGN_IN: &[Component] = &[SignInPage, platform::auth::passkey::COMPONENT];

/// A live stream's status, which the catalog and the Operations Attention queue render: both areas
/// list it, so its stylesheet is one those two share. Its Live badge's dot is the kit's `LiveDot`,
/// whose rules are `StatusDot`'s.
pub const LIVE: &[Component] = &[platform::ui::status_dot::StatusDot, LiveStatus];

/// The postage screen's components: its area's stylesheet.
pub const POSTAGE: &[Component] =
    &[platform::ui::card::Card, PolicyTable, PolicyFields, PolicySheet, Lifecycle, corten_ui::dialog::COMPONENT];

/// A form's typed values and what is wrong with them.
#[derive(Clone, Debug)]
pub struct Draft<T> {
    pub input: T,
    pub errors: Errors,
}

impl<T> Draft<T> {
    pub fn new(input: T) -> Self {
        Draft { input, errors: Errors::new() }
    }
}

/// Forms that come back from a failed submit, and a preview's result, in place of the defaults.
#[derive(Default)]
pub struct Forms {
    pub create: Option<Draft<PolicyInput>>,
    pub revise: Option<Draft<PolicyInput>>,
    pub activate: Option<Draft<ActivateInput>>,
    pub retire: Option<Draft<RetireInput>>,
    pub clone: Option<Draft<CloneInput>>,
    pub preview: Option<PackagePlan>,
}

/// Now, as `new Date().toISOString()` writes it: the default for "effective from".
pub fn now_iso() -> String {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    let (secs, millis) = (now.as_secs() as i64, now.subsec_millis());
    let (days, rest) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    // Howard Hinnant's civil_from_days.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{millis:03}Z", rest / 3_600, rest % 3_600 / 60, rest % 60)
}

/// The document around every page: admin-web's frame (its sections and the commerce pages) for
/// `viewer` and their color mode, `title`, the page's own `head` tags and the page
/// (`children`). A client navigation gets only the title, the head tags, `<main>`'s children and
/// the section's pages beside `<main>` (`SectionNav`, in the element marked `page`; empty on the home), which differ
/// by section.
/// The viewer is the handler's `Caller`, or the error page's.
///
/// Outside `<main>` is corten-ui's toaster, kept by a navigation: it shows a redirect's notice
/// (`req.notice()`) and says a `data-patch` submit that got no answer (`corten:error`), so a
/// write that did not go through is never silent.
#[component]
pub fn Layout<'a, H: Render, C: Render>(
    req: &'a Req,
    viewer: Option<&'a Viewer>,
    title: &'a str,
    head: H,
    children: C,
) -> impl Document + 'a {
    let p: Pilot = req.t();
    let toaster = html! {
        <Toasts>
            <Toaster
                close={p.shell_toast_close()}
                seconds={5}
                toast={Toast { message: req.notice(), failed: false }}
                failed={p.shell_not_sent()}
            />
        </Toasts>
    };
    html! {
        <Frame req={req} viewer={viewer} title={title} head={head} toaster={toaster}>{children}</Frame>
    }
}

/// `Layout` for a page that draws its own toaster: the catalog's (`catalog::views::Toasts`),
/// which says what the write before did from the address it redirected to (`done`), and a
/// `data-patch` submit that got no answer. One toaster per page, since each listens on the
/// document and owns `#ui-toast`.
#[component]
pub fn OwnToastLayout<'a, H: Render, C: Render>(
    req: &'a Req,
    viewer: Option<&'a Viewer>,
    title: &'a str,
    head: H,
    children: C,
) -> impl Document + 'a {
    html! {
        <Frame req={req} viewer={viewer} title={title} head={head} toaster="">{children}</Frame>
    }
}

/// The page's main content, where the skip link goes (admin-web's `#main-content`).
#[derive(Id)]
pub struct MainContentId;

/// The document `Layout` and `OwnToastLayout` draw: admin-web's skip link to the main content first,
/// then the navigation, the page and the toaster (`toaster`) after `<main>`.
#[component(css)]
fn Frame<'a, H: Render, T: Render, C: Render>(
    req: &'a Req,
    viewer: Option<&'a Viewer>,
    title: &'a str,
    head: H,
    toaster: T,
    children: C,
) -> impl Document + 'a {
    let p: Pilot = req.t();
    // The service worker installs a single offline document for every visitor.
    let account = viewer.map(|v| v.presentation);
    let choice = if req.is_current(&crate::site::offline_page::Offline, false) {
        platform::session::ColorMode::VISITOR_DEFAULT
    } else {
        account.map_or_else(|| platform::session::ColorMode::of(req), |p| p.color_mode)
    };
    let theme = choice.theme();
    html! {
        <!DOCTYPE html>
        <html lang={req.lang()} data-theme={theme} data-color-mode={choice.as_str()}>
            <head>
                <meta charset="utf-8">
                <meta name="viewport" content="width=device-width, initial-scale=1">
                <link
                    rel="preload"
                    as="font"
                    type="font/woff2"
                    crossorigin
                    href={req.asset(crate::app::Static::FONTS_IBM_PLEX_SANS_LATIN_400_NORMAL_WOFF2)}
                >
                <link rel="stylesheet" href={req.asset(crate::app::Static::FONTS_CSS)}>
                <link rel="stylesheet" href={req.asset(crate::app::Static::STYLE_CSS)}>
                <link rel="stylesheet" media="print" href={req.asset(crate::app::Static::PRINT_CSS)}>
                <title>{title}</title>
                {head}
                <Corten />
                <script type="module" src={req.asset(crate::app::Static::APP_JS)}></script>
            </head>
            <body class={theme::PageCanvas {}} data-reduced-motion={account.and_then(|p| p.motion_override())}>
                <a class={Skip} href={MainContentId.fragment()}>{p.shell_skip()}</a>
                if let Some(viewer) = viewer {
                    <AdminNav p={p} req={req} viewer={viewer} />
                }
                <div class={Body}>
                    <div class={Pages} page id={SectionNavId}>
                        if let Some(viewer) = viewer {
                            <SectionNav p={p} req={req} viewer={viewer} />
                        }
                    </div>
                    <main
                        class={(Main, platform::ui::motion::PageTransition {})}
                        id={MainContentId}
                        tabindex="-1"
                        on:connect={platform::ui::motion::page::mount(target, signal)}
                    >
                        {children}
                    </main>
                </div>
                <platform::ui::missing_picture::LostPictures words={p.shell_picture_lost()} />
                {toaster}
            </body>
        </html>
    }
}

/// The page for a failed request, in the layout (`App::error_page`), for who is asking: the staff
/// member's nav and theme, and none for someone not signed in or when the session could not be
/// read. Under `corten dev` it shows the error; Corten sends it with `X-Robots-Tag: noindex`.
pub async fn error_page(failure: Failure, req: Req, viewer: Option<Caller<Viewer>>) -> HtmlResult {
    let p: Pilot = req.t();
    let site: SiteMsg = req.t();
    let read = platform::session::Asked::repeatable(&req);
    let server_error = failure.status().is_server_error();
    // A read that has not caught up with the write its address names (`read_failed`), and nothing
    // else: a write that failed must never read as saved.
    let pending = read
        && matches!(&failure, Failure::Failed { status, .. } if *status == StatusCode::SERVICE_UNAVAILABLE)
        && platform::session::Appearance::return_to(&req).contains("afterWrite=");
    // Each case is named, so a case Corten adds stops this compiling.
    let (title, text) = match &failure {
        // An unknown address, or a record the API does not have.
        Failure::NotFound => (site.root_not_found_title(), p.error_not_found()),
        Failure::Refused { .. } | Failure::CrossSite => (p.error_forbidden_title(), p.error_forbidden()),
        _ if pending => (p.error_pending_title(), p.error_pending_about()),
        Failure::Failed { status, .. } if *status == StatusCode::FORBIDDEN => (p.error_forbidden_title(), p.error_forbidden()),
        // The request did not arrive whole before the deadline (a 408 under `corten::serve`): an
        // upload whose connection stopped sending.
        Failure::Failed { status, .. } if *status == StatusCode::REQUEST_TIMEOUT => {
            (p.error_not_received_title(), p.error_not_received())
        }
        // The platform API could not say whose the session is (`Refused::unavailable`).
        Failure::Unidentified { .. } => (p.error_unidentified_title(), p.error_unidentified()),
        // A write that got no answer may have gone through: say so, and do not invite another.
        _ if server_error && !read => (p.error_failed_title(), p.error_unconfirmed()),
        Failure::WrongMethod
        | Failure::UnknownMethod
        | Failure::Rejected { .. }
        | Failure::Failed { .. }
        | Failure::Panicked { .. }
        | Failure::TimedOut
        | Failure::Offline => (p.error_failed_title(), if server_error { p.error_failed() } else { p.error_not_completed() }),
    };
    let detail = failure.detail().map(str::to_owned);
    let viewer = viewer.map(|Caller(viewer)| viewer);
    // Without a viewer there is no shell to name the product.
    let brand = viewer.is_none().then(|| p.error_brand());
    let identified = !matches!(failure, Failure::Unidentified { .. });
    let retry = (read && server_error).then(|| if pending { p.error_pending_check() } else { p.error_retry() });
    // Home is the second choice beside Try again, and the only one without it.
    let variant = if retry.is_some() { ButtonVariant::Outline } else { ButtonVariant::Primary };
    // Nothing can be typed here, so the page asks for itself again until the write is readable or
    // its receipt is too old to wait for.
    let again = pending.then_some(ReadAgain { after: Duration::from_secs(2) });
    req.page(html! {
        <Layout req={&req} viewer={viewer.as_ref()} title={title} head={again}>
            <RecoveryState title={title} text={text} brand={brand} retry={retry}>
                if identified {
                    <a class={Button { variant, size: ButtonSize::Md }} href={crate::site::files::Home}>
                        {site.root_go_to_admin_home()}
                    </a>
                }
            </RecoveryState>
            if let Some(detail) = &detail {
                <pre>{detail}</pre>
            }
        </Layout>
    })
}

/// What a page says while it is drawn without the write before it (`catching_up`), and a link that
/// reads it again. Only the reader asks: Corten's `ReadAgain` replaces the page, and with it what
/// is typed in its forms.
pub fn saved_unseen(p: Pilot) -> impl Render {
    html! {
        {p.error_pending()}
        " "
        <a href="" data-reload>{p.error_pending_check()}</a>
    }
}

/// A link to an admin-web page outside the pilot.
pub fn admin_web(path: &str) -> Option<Uri> {
    format!("{}{path}", crate::app::admin_web_origin()).parse().ok()
}

/// The operator's zone, for `t.date_time(..).zone(&here)`: Corten writes times in UTC unless told,
/// and takes the zone as its `Zone`. Admin dates are in the operator's zone, not the visitor's
/// (corten-ui's `LocalTime`, todd-skelton/corten#387, is for that).
#[derive(Clone, Debug)]
pub struct Here(pub jiff::tz::TimeZone);

impl corten::i18n::Zone for Here {
    fn offset(&self, at: std::time::SystemTime) -> i32 {
        jiff::Timestamp::try_from(at).map_or(0, |at| self.0.to_offset(at).seconds())
    }
}

/// Where an admin-web `path` (query and all) goes: the pilot's own page when it serves one there
/// (every page the pilot ports keeps admin-web's path), or admin-web's.
pub fn link_to(req: &Req, path: &str) -> Option<String> {
    match corten::Local::parse(path) {
        Some(local) if req.serves(&local) => Some(local.to_string()),
        _ => admin_web(path).map(|uri| uri.to_string()),
    }
}

/// The list, and the selected policy's sheet.
pub fn page<'a>(t: Msg, p: Pilot, screen: &'a Screen, forms: Forms) -> impl Render + 'a {
    let now = now_iso();
    let create =
        forms.create.unwrap_or_else(|| Draft::new(PolicyInput::new(t.list_default_policy(), &now, "", &default_payload())));
    let (mut active, mut candidates, mut retired) = (Vec::new(), Vec::new(), Vec::new());
    for policy in &screen.policies.items {
        match policy.status.as_str() {
            "active" => active.push(policy),
            "retired" => retired.push(policy),
            _ => candidates.push(policy),
        }
    }
    let sheet = screen.selected.as_ref().map(|policy| {
        let activate = forms.activate.unwrap_or_else(|| {
            Draft::new(ActivateInput {
                label: policy.label.clone(),
                activation_reason: t.detail_activation_reason_default().into(),
            })
        });
        let retire = forms.retire.unwrap_or_else(|| {
            Draft::new(RetireInput {
                label: policy.label.clone(),
                retirement_reason: t.detail_retirement_reason_default().into(),
            })
        });
        let clone = forms.clone.unwrap_or_else(|| {
            Draft::new(CloneInput {
                clone_label: t.detail_rollback_draft(&policy.label).to_string(),
                clone_effective_from: now.clone(),
                clone_effective_until: String::new(),
            })
        });
        let revise = forms.revise.unwrap_or_else(|| Draft::new(PolicyInput::of(policy)));
        (policy, revise, activate, retire, clone)
    });
    let close = url::Policies { limit: keep(screen.limit, 50), offset: keep(screen.offset, 0), ..Default::default() };
    let preview = forms.preview;
    html! {
        <PageHeader eyebrow={t.common_ordering()} title={t.list_title()} description={t.list_description()} />
        <Banner title={t.list_immutable_title()} description={t.list_immutable_description()} />
        <Section title={t.list_create_draft()}><CreateForm t={t} form={&create} /></Section>
        <PolicyTable
            t={t}
            title={t.list_active_policies()}
            policies={&active}
            empty_title={t.list_active_empty_title()}
            empty_description={t.list_active_empty_description()}
            screen={screen}
        />
        <PolicyTable
            t={t}
            title={t.list_candidates()}
            policies={&candidates}
            empty_title={t.list_candidates_empty_title()}
            empty_description={t.list_candidates_empty_description()}
            screen={screen}
        />
        <PolicyTable
            t={t}
            title={t.list_retired_archive()}
            policies={&retired}
            empty_title={t.list_retired_empty_title()}
            empty_description={t.list_retired_empty_description()}
            screen={screen}
        />
        <Pagination p={p} screen={screen} />
        if let Some((policy, revise, activate, retire, clone)) = &sheet {
            <PolicySheet
                t={t}
                policy={policy}
                close={&close}
                revise={revise}
                activate={activate}
                retire={retire}
                clone={clone}
                preview={preview.as_ref()}
            />
        }
    }
}

/// A query value, left out when it is the default.
pub fn keep(value: u32, default: u32) -> Option<u32> {
    (value != default).then_some(value)
}
