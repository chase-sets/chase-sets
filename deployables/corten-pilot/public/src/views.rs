//! The pages' views. Each component's stylesheet is next to it in `views/`; `static/style.css` has
//! the element defaults and the fonts.
use corten::{Component, prelude::*};
use corten_ui::{Toast, Toaster};
use platform::{
    buttons::{outline, primary},
    chart::TimeSeries,
    surface::Surface,
    theme,
    ui::{empty_state::EmptyState, recovery_state::RecoveryState, toasts::Toasts},
};

use crate::{app::url, text::MarketMsg};

/// The page's main content, where the skip link goes.
#[derive(Id)]
pub struct MainContentId;

#[derive(Id)]
struct HomeNavId;

#[derive(Id)]
struct AnnouncementsId;

mod compare_page;
mod help_page;
mod home_page;
mod market_page;
mod policy_page;
mod unsubscribe_page;
mod welcome_page;

pub use compare_page::{ComparePage, ContactPage, FeeCalculator, FeeCalculatorId};
pub use help_page::{DeveloperArticle, DeveloperPortal, HelpArticlePage, HelpCategoryPage, HelpHub};
pub use home_page::{AppearancePicker, HomePage};
pub use market_page::{MarketPage, Screen};
pub use policy_page::PolicyPage;
pub use unsubscribe_page::UnsubscribePage;
pub use welcome_page::{WaveStatus, WelcomePage};

/// Every page's components: the design system's tokens, the error page's, the home page's and the
/// policy, welcome and help pages'. The home page is outside every area (it is `/`) and it is the page most
/// visitors open first, so its stylesheet is in `components.css`; the policy pages are seven
/// addresses at the root, which no area's prefix can cover (todd-skelton/corten#93), and their
/// stylesheet is small (README decision 79). The welcome page is where Join lands, so most of
/// the home page's visitors who act open it next; the unsubscribe page shares its stylesheet. The kit's `VisuallyHidden` is the market chart's
/// summary, its `Segmented` the hero's role choice, and its `Progress` the welcome page's referral bar.
/// Its `Button` is on every page but the policies', the error page's too, so it is here and before the pages' own sheets.
pub const COMPONENTS: &[Component] = &[
    theme::TOKENS,
    platform::numeric_value::NumericValue,
    platform::heading::PageTitle,
    platform::ink_foil::FoilPanel,
    Surface,
    theme::PageCanvas,
    theme::BrandFoilText,
    platform::brand_mark::BrandMark,
    platform::ui::icon::Icon,
    platform::ui::missing_picture::MissingPicture,
    platform::ui::missing_picture::lost::COMPONENT,
    platform::ui::button::Button,
    platform::ui::badge::Badge,
    platform::ui::chip::Chip,
    platform::ui::alert::Alert,
    platform::callout::Callout,
    platform::ui::orientation::OrientationRail,
    platform::ui::motion::Motion,
    platform::ui::motion::page::COMPONENT,
    platform::ui::visually_hidden::VisuallyHidden,
    platform::ui::progress::Progress,
    platform::ui::segmented::Segmented,
    RecoveryState,
    HomeLayout,
    HomePage,
    home_page::handlers::COMPONENT,
    PolicyPage,
    WelcomePage,
    corten_ui::CopyButton,
    Toasts,
    Toaster,
];

/// The help center's components (`/help`, `/sales-fees` and `/press`), in a stylesheet those
/// pages share.
pub const HELP: &[Component] = &[HelpHub];

/// The compare pages' and Contact's components (`/compare` and `/contact`), in a stylesheet
/// those pages share.
pub const COMPARE: &[Component] = &[ComparePage];

/// The market pages' components (`/market`): the page, its chart, what a chart with too little to
/// draw says, and the kit's Stats.
pub const MARKET: &[Component] = &[EmptyState, MarketPage, TimeSeries, platform::ui::stats::Stats];

/// Browser chrome accepts concrete colors, not CSS variables. Media queries keep System live.
#[component]
fn BrowserColors(mode: platform::session::ColorMode) -> impl Render {
    use platform::session::ColorMode;
    let (dark, light) = match mode {
        ColorMode::Dark => ("all", "not all"),
        ColorMode::Light => ("not all", "all"),
        ColorMode::System => ("(prefers-color-scheme: dark)", "(prefers-color-scheme: light)"),
    };
    html! {
        <meta name="theme-color" data-scheme="dark" media={dark} content={crate::site::DARK_BACKGROUND}>
        <meta name="theme-color" data-scheme="light" media={light} content={crate::site::LIGHT_BACKGROUND}>
    }
}

/// The document around every page (public-web's root `Layout`): the theme color, the manifest and
/// the favicon, `title`, the
/// page's own `head` tags (description, social, canonical, robots, JSON-LD) and the page. No
/// shell: public-web's pages draw their own. A client navigation gets only the title, the head
/// tags and `<main>`'s children. Outside `<main>` is corten-ui's toaster, which says a `data-patch`
/// submit that got no answer (`corten:error`), as `HomeLayout`'s does.
#[component]
pub fn Layout<'a, T: Render, H: Render, C: Render>(req: &'a Req, title: T, head: H, children: C) -> impl Document + 'a {
    let p: crate::text::Pilot = req.t();
    let mode = platform::session::ColorMode::of(req);
    html! {
        <!DOCTYPE html>
        <html lang={req.lang()} data-theme={mode.theme()} data-color-mode={mode.as_str()}>
            <head>
                <meta charset="utf-8">
                <meta name="viewport" content="width=device-width, initial-scale=1">
                <BrowserColors mode={mode} />
                <link rel="manifest" href={url::files::WebManifest}>
                <link rel="icon" href={url::files::FaviconSvg} type="image/svg+xml">
                <link rel="alternate icon" href={url::files::FaviconIco} sizes="any">
                <link
                    rel="preload"
                    as="font"
                    type="font/woff2"
                    crossorigin
                    href={req.asset(crate::app::Static::FONTS_SPACE_GROTESK_LATIN_600_NORMAL_WOFF2)}
                >
                <link rel="stylesheet" href={req.asset(crate::app::Static::FONTS_CSS)}>
                <link rel="stylesheet" href={req.asset(crate::app::Static::STYLE_CSS)}>
                <link rel="stylesheet" media="print" href={req.asset(crate::app::Static::PRINT_CSS)}>
                <title>{title}</title>
                {head}
                <Corten />
                <script type="module" src={req.asset(crate::app::Static::APP_JS)}></script>
            </head>
            <body class={theme::PageCanvas {}}>
                <main
                    class={platform::ui::motion::PageTransition {}}
                    on:connect={platform::ui::motion::page::mount(target, signal)}
                >
                    {children}
                </main>
                <platform::ui::missing_picture::LostPictures words={p.shell_picture_lost()} />
                <Toasts>
                    <Toaster
                        close={p.shell_toast_close()}
                        seconds={5}
                        toast={Toast { message: req.notice(), failed: false }}
                        failed={p.shell_not_sent()}
                    />
                </Toasts>
            </body>
        </html>
    }
}

/// The public-presence shell (`PublicPresencePageShell`) around the home page: the skip link, the
/// promo bar, the nav, the page and the footer, on the design system's wide container. A client
/// navigation between it and a page in the other [`Layout`] loads the page in full, since Corten's
/// shell key names the layout.
#[component(css)]
pub fn HomeLayout<'a, T: Render, H: Render, C: Render>(
    req: &'a Req,
    t: crate::text::HomeMsg,
    p: crate::text::Pilot,
    promos: &'a [crate::presence::Promo],
    web: &'a str,
    title: T,
    head: H,
    children: C,
) -> impl Document + 'a {
    let mode = platform::session::ColorMode::of(req);
    html! {
        <!DOCTYPE html>
        <html lang={req.lang()} data-theme={mode.theme()} data-color-mode={mode.as_str()}>
            <head>
                <meta charset="utf-8">
                <meta name="viewport" content="width=device-width, initial-scale=1">
                <BrowserColors mode={mode} />
                <link rel="manifest" href={url::files::WebManifest}>
                <link rel="icon" href={url::files::FaviconSvg} type="image/svg+xml">
                <link rel="alternate icon" href={url::files::FaviconIco} sizes="any">
                <link
                    rel="preload"
                    as="font"
                    type="font/woff2"
                    crossorigin
                    href={req.asset(crate::app::Static::FONTS_SPACE_GROTESK_LATIN_600_NORMAL_WOFF2)}
                >
                <link rel="stylesheet" href={req.asset(crate::app::Static::FONTS_CSS)}>
                <link rel="stylesheet" href={req.asset(crate::app::Static::STYLE_CSS)}>
                <link rel="stylesheet" media="print" href={req.asset(crate::app::Static::PRINT_CSS)}>
                <title>{title}</title>
                {head}
                <Corten />
                <script type="module" src={req.asset(crate::app::Static::APP_JS)}></script>
            </head>
            <body class={theme::PageCanvas {}}>
                <a class={Skip} href={MainContentId.fragment()}>{p.shell_skip()}</a>
                <div class={Shell}>
                    <div page id={AnnouncementsId} class={Announcements}>
                        if !promos.is_empty() {
                            <home_page::PromoBar p={p} promos={promos} web={web} />
                        }
                    </div>
                    <div page id={HomeNavId}><home_page::HomeNav req={req} t={t} /></div>
                    <main
                        class={(Main, platform::ui::motion::PageTransition {})}
                        id={MainContentId}
                        on:connect={platform::ui::motion::page::mount(target, signal)}
                    >
                        {children}
                    </main>
                    <home_page::HomeFooter t={t} web={web} />
                </div>
                <platform::ui::missing_picture::LostPictures words={p.shell_picture_lost()} />
                <Toasts>
                    <Toaster
                        close={p.shell_toast_close()}
                        seconds={5}
                        toast={Toast { message: req.notice(), failed: false }}
                        failed={p.shell_not_sent()}
                    />
                </Toasts>
            </body>
        </html>
    }
}

/// The page for a failed request (`App::error_page`, public-web's `ErrorBoundary` and its
/// not-found route): what happened, Try again when loading the address again repeats nothing, and
/// Home. Corten sends it with `X-Robots-Tag: noindex` and never to a shared cache.
pub async fn error_page(failure: Failure, req: Req) -> HtmlResult {
    let t: MarketMsg = req.t();
    let p: crate::text::Pilot = req.t();
    let read = platform::session::Asked::repeatable(&req);
    let server_error = failure.status().is_server_error();
    // Each case is named, so a case Corten adds stops this compiling.
    let (title, text) = match &failure {
        Failure::NotFound => (t.root_page_not_found(), t.root_page_not_found_description()),
        // A write that got no answer may have gone through: say so, and do not invite another.
        _ if server_error && !read => (p.error_failed_title(), p.error_unconfirmed()),
        Failure::WrongMethod
        | Failure::UnknownMethod
        | Failure::Refused { .. }
        | Failure::CrossSite
        | Failure::Unidentified { .. }
        | Failure::Rejected { .. }
        | Failure::Failed { .. }
        | Failure::Panicked { .. }
        | Failure::TimedOut
        | Failure::Offline => (p.error_failed_title(), if server_error { p.error_failed() } else { p.error_not_completed() }),
    };
    let head_title = format!("{title} | {}", p.shell_site());
    let detail = failure.detail().map(str::to_owned);
    let retry = (read && server_error).then(|| p.error_retry());
    // Home is the second choice beside Try again, and the only one without it.
    let home = if retry.is_some() { outline() } else { primary() };
    req.page(html! {
        <Layout req={&req} title={head_title} head="">
            <RecoveryState title={title} text={text} brand={None} retry={retry}>
                <a class={home} href={url::files::Home}>{t.root_go_home()}</a>
            </RecoveryState>
            if let Some(detail) = &detail {
                <pre>{detail}</pre>
            }
        </Layout>
    })
}
