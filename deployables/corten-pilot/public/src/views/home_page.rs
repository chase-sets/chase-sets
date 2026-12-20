//! The home page's views: the public-presence shell's parts (promo bar,
//! nav, footer; [`crate::views::HomeLayout`] puts them around `<main>`) and the page: the hero
//! with its form, the game roster, open offers, the fee comparison, the founders offer, the full
//! form and the FAQ, with the sticky calls to action.
//!
//! Everything reads and works without script: the hero's buy, sell or both is three radios, the
//! disclosures are `<details>`, the promo bar shows its first message, and both forms post. The
//! script (`home.js`) adds what public-web's React adds: the buyer's hero when the visitor picks
//! Buy, the two forms' choices kept in step, the promo bar's turns, the sticky bars, the referrer
//! in the forms, and the analytics events.
use corten::prelude::*;
use platform::{
    brand_mark::BrandMark,
    glyphs,
    ink_foil::{AmountBreakdown, AmountLine},
    numeric_value::MoneyDisplay,
    surface::{Elevation, Surface},
    ui::{
        icon::Icon as KitIcon,
        motion::{Effect, Motion},
        segmented::{Legend, SegmentedRadio, SegmentedRadios, SegmentedWidth},
    },
};

use crate::{
    api::showcase::Print as CatalogPrint,
    home::{Game, Interest, Panel, Role, Screen, Variant},
    presence::{Promo, Tone},
    text::{HomeMsg, Pilot},
};

corten::script::script!(pub mod handlers = "home.js");

/// The hero's form, which the nav, the compare pages, the structured data and the roster link to.
#[derive(Id)]
pub struct WaitlistFormId;
/// The full form, which the sticky bars link to.
#[derive(Id)]
pub struct WaitlistFormFinalId;

const HERO_FORM: &str = <WaitlistFormId as corten::view::Id>::NAME;
const FINAL_FORM: &str = <WaitlistFormFinalId as corten::view::Id>::NAME;

/// A number as public-web's translator writes one in a message (`String(value)`).
fn plain(value: f64) -> String {
    if value.fract() == 0.0 && value.abs() < 1e15 { format!("{}", value as i64) } else { value.to_string() }
}

/// `heroTitleContent`: the title around its one foil word, when the word is in it once.
fn foil<'a>(title: &'a str, word: &str) -> Option<(&'a str, &'a str, &'a str)> {
    let boundary = |c: Option<char>| c.is_none_or(|c| !c.is_alphanumeric() && c != '_');
    let found: Vec<usize> = title
        .match_indices(word)
        .map(|(at, _)| at)
        .filter(|&at| boundary(title[..at].chars().next_back()) && boundary(title[at + word.len()..].chars().next()))
        .collect();
    match found.as_slice() {
        [at] => Some((&title[..*at], &title[*at..*at + word.len()], &title[*at + word.len()..])),
        _ => None,
    }
}

/// The page, inside `<main>`.
#[component(css)]
pub fn HomePage<'a>(req: &'a Req, t: HomeMsg, p: Pilot, screen: &'a Screen, prints: &'a [CatalogPrint]) -> impl Render {
    let variant = screen.variant();
    let failed = screen.sent.is_some();
    html! {
        <div
            class={(Home, Motion { effect: Effect::Controls })}
            data-variant={variant.as_str()}
            data-page-path={&screen.landing.source.page_path}
            data-failed={failed.then_some("")}
            on:connect={handlers::start(target)}
            on:change={handlers::change(event, target)}
            on:click={handlers::click(event, target)}
            on:focusin={handlers::focused(event, target)}
            on:submit={handlers::submitted(event, target)}
        >
            <Hero req={req} t={t} p={p} screen={screen} prints={prints} />
            if !screen.promos.is_empty() {
                <PromoBar p={p} promos={&screen.promos} web={&screen.web} />
            }
            <Roster t={t} screen={screen} />
            <OpenOffers t={t} />
            <Fees t={t} screen={screen} />
            <Founders t={t} screen={screen} />
            <FinalCta t={t} screen={screen} />
            <Faq t={t} screen={screen} />
            <Sticky t={t} />
        </div>
    }
}

// Outbound addresses only: the marketplace owns the handlers and the access check.
#[derive(Route)]
#[route("/search")]
struct Search;

#[derive(Route)]
#[route("/account/sales")]
struct Sales;

#[derive(Id)]
struct CompareShippingId;
#[derive(Id)]
struct CollectionId;
#[derive(Id)]
struct ShippingTitleId;

#[component(css = HomePage)]
fn Hero<'a>(req: &'a Req, t: HomeMsg, p: Pilot, screen: &'a Screen, prints: &'a [CatalogPrint]) -> impl Render {
    let variant = screen.variant();
    let origin = screen.marketplace.trim_end_matches('/');
    let search = format!("{origin}{}", Search.href());
    let seller = format!("{origin}{}", Sales.href());
    let shelf = [
        (glyphs::TAG, t.home_collection_singles(), t.home_collection_singles_detail()),
        (glyphs::STAR, t.home_collection_graded(), t.home_collection_graded_detail()),
        (glyphs::BAG, t.home_collection_sealed(), t.home_collection_sealed_detail()),
    ];
    html! {
        <section class={Hero} data-section="hero">
            <div class={HeroGrid}>
                <div class={Pitch}>
                    <p class={Kicker}>
                        <KitIcon glyph={glyphs::STAR} />
                        {t.home_collection_kicker()}
                    </p>
                    <HeroTitle t={t} variant={Variant::SellerFirst} shown={variant == Variant::SellerFirst} />
                    <HeroTitle t={t} variant={Variant::BuyerFirst} shown={variant == Variant::BuyerFirst} />
                </div>
                <Collection req={req} t={t} origin={origin} prints={prints} campaign={screen.landing.game} />
                <div class={Access}>
                    <SignupPanel t={t} screen={screen} panel={Panel::Hero} />
                </div>
            </div>
            <StartHere t={t} search={&search} seller={&seller} />
            <div class={Examples}>
                <p class={Eyebrow} id="collection-examples">{t.home_collection_browse()}</p>
                <ul class={Shelf} aria-labelledby="collection-examples">
                    for (glyph, label, detail) in shelf {
                        <li class={Department}>
                            <KitIcon glyph={glyph} />
                            <div>
                                <strong>{label}</strong>
                                <span>{detail}</span>
                            </div>
                        </li>
                    }
                </ul>
                <p class={Note}>{t.home_collection_rights()}</p>
            </div>
            <div class={Invitation}>
                <HeroCopy t={t} p={p} variant={Variant::SellerFirst} shown={variant == Variant::SellerFirst} />
                <HeroCopy t={t} p={p} variant={Variant::BuyerFirst} shown={variant == Variant::BuyerFirst} />
            </div>
        </section>
    }
}

/// A first-visit orientation rail: visitors can choose a useful next step without guessing
/// whether the page is for buying, selling, or prelaunch discovery.
#[component(css = HomePage)]
fn StartHere(t: HomeMsg, search: &str, seller: &str) -> impl Render {
    let waitlist = format!("#{HERO_FORM}");
    let choices = [
        (
            glyphs::TAG,
            t.waitlist_hero_intent_buy(),
            t.home_buyer_hero_description(),
            t.home_collection_search(),
            search.to_owned(),
            false,
        ),
        (
            glyphs::STORE,
            t.waitlist_hero_intent_sell(),
            t.home_collection_seller_plan(),
            t.home_collection_seller(),
            seller.to_owned(),
            false,
        ),
        (glyphs::STAR, t.waitlist_hero_intent_both(), t.waitlist_compact_description(), t.waitlist_form_title(), waitlist, true),
    ];
    html! {
        <section class={Orientation} aria-labelledby="start-here-title">
            <div class={OrientationHead}>
                <p class={Eyebrow}>{t.home_collection_invited()}</p>
                <h2 id="start-here-title">{t.waitlist_hero_intent_label()}</h2>
                <p>{t.home_collection_browse()}</p>
            </div>
            <ul class={OrientationGrid}>
                for (glyph, label, detail, action, href, early_access) in choices {
                    <li class={OrientationCard}>
                        <KitIcon glyph={glyph} />
                        <div>
                            <h3>{label}</h3>
                            <p>{detail}</p>
                            <a
                                class={(Shop, OrientationAction)}
                                href={href}
                                data-cta={early_access.then_some("orientation_early_access")}
                            >
                                {action}
                            </a>
                        </div>
                    </li>
                }
            </ul>
        </section>
    }
}

#[component(css = HomePage)]
fn HeroTitle(t: HomeMsg, variant: Variant, shown: bool) -> impl Render {
    let buyer = variant == Variant::BuyerFirst;
    let (title, word) = if buyer { (t.home_buyer_hero_title(), "card") } else { (t.home_title(), "set") };
    let parts = foil(title, word);
    html! {
        <div class={Lead} data-variant-copy={variant.as_str()} hidden={!shown}>
            <h1 class={Headline}>
                match parts {
                    Some((before, word, after)) => {
                        {before}<span class={platform::theme::BrandFoilText {}}>{word}</span>{after}
                    }
                    None => { {title} }
                }
            </h1>
            <p class={Intro}>{if buyer { t.home_buyer_hero_description() } else { t.home_description() }}</p>
        </div>
    }
}

#[derive(Route)]
#[route("/items/{slug}")]
struct CatalogItem<'a> {
    slug: &'a str,
}

/// These examples identify published products, not stock or offers. Never substitute an
/// unrelated image for an example: the live row carries its own title and item link.
#[component(css = HomePage)]
fn Collection<'a>(req: &'a Req, t: HomeMsg, origin: &'a str, prints: &'a [CatalogPrint], campaign: Option<Game>) -> impl Render {
    use crate::app::Static;

    html! {
        <div class={Collection} data-collection-art>
            if prints.is_empty() {
                // Publisher examples only. Each panel identifies its own set, not a seller's copy.
                let examples = [
                    (Game::OnePiece, "One Piece", t.home_collection_one_piece(), "Monkey.D.Luffy", "OP01-003", Static::HOME_LUFFY_OP01_003_WEBP),
                    (Game::Pokemon, "Pokémon", t.home_collection_pokemon(), "Bulbasaur", "166/165", Static::HOME_BULBASAUR_166_WEBP),
                    (Game::Lorcana, "Lorcana", t.home_collection_lorcana(), "Ariel - Whoseit Collector", "137/204", Static::HOME_ARIEL_137_WEBP),
                ];
                let featured = campaign.filter(|game| examples.iter().any(|e| e.0 == *game)).unwrap_or(Game::Pokemon);
                <fieldset class={Scene} data-checklist>
                    <legend class={PickerTitle}>{t.home_collection_pick()}</legend>
                    for (id, game, set, name, number, art) in examples {
                        let initial = id == featured;
                        <label class={Print} data-print={id.slug()}>
                            <input
                                type="radio"
                                name="print"
                                value={number}
                                checked={initial}
                                aria-label={&format!("{game}, {name}, {set}, {number}")}
                            >
                            <span class={Serial}>{game}</span>
                            <span class={Face}>
                                <img
                                    src={req.asset(art)}
                                    alt=""
                                    loading={if initial { "eager" } else { "lazy" }}
                                    fetchpriority={if initial { "high" } else { "low" }}
                                >
                                <span class={Identity}>
                                    <span>{t.home_collection_example_prints()}</span>
                                    <strong>{name}</strong>
                                    <span>{set}</span>
                                    <span>{number}</span>
                                </span>
                            </span>
                        </label>
                    }
                </fieldset>
            } else {
                <section class={Gallery} aria-label={t.home_collection_catalog()} data-catalog-prints>
                    <p class={Guide}>{t.home_collection_catalog()}</p>
                    for (index, print) in prints.iter().enumerate() {
                        let link = format!("{origin}{}", CatalogItem { slug: &print.slug }.href());
                        <a class={CatalogPrintLink} href={&link}>
                            <img
                                src={&print.src}
                                srcset={&print.srcset}
                                sizes="(min-width: 768px) 160px, 28vw"
                                width={print.width}
                                height={print.height}
                                alt=""
                                fetchpriority={(index == 0).then_some("high")}
                            >
                            <strong>{&print.title}</strong>
                            <span>{&print.subtitle}</span>
                        </a>
                    }
                </section>
            }
            <div class={Caption}>
                <div>
                    <span class={Eyebrow}>{t.home_collection_example()}</span>
                    <strong>{t.home_collection_finish()}</strong>
                </div>
                <a
                    class={Compare}
                    id={CollectionId}
                    href={CompareShippingId.fragment()}
                    on:click={handlers::compareShipping(event, target)}
                >
                    {t.home_collection_compare()}
                    <KitIcon glyph={glyphs::CHEVRON_RIGHT} />
                </a>
            </div>
            <ShippingExample t={t} />
        </div>
    }
}

/// No form or client cart: native radios select between two illustrative estimates.
#[component(css = HomePage)]
fn ShippingExample(t: HomeMsg) -> impl Render {
    use corten::i18n::{Currency, Minor};
    let money = |cents: i64| MoneyDisplay::Formatted(t.money(Minor(cents), Currency::new("USD")).to_string());
    html! {
        <div class={ExampleBody} id={CompareShippingId} tabindex="-1">
            <div class={ExampleHead}>
                <span class={Eyebrow}>{t.home_collection_example()}</span>
                <a class={(Button, Secondary)} href={CollectionId.fragment()} on:click={handlers::dismiss(event, target)}>
                    {t.home_collection_close()}
                </a>
            </div>
            <h2 class={SectionTitle} id={ShippingTitleId}>{t.home_collection_finish()}</h2>
            <p class={Note}>{t.home_collection_copies()}</p>
            <SegmentedRadios legend={Legend::Hidden(t.home_collection_choose())} width={SegmentedWidth::Fill}>
                <SegmentedRadio label={t.home_collection_split()}>
                    <input type="radio" name="shipping" value="split" checked>
                </SegmentedRadio>
                <SegmentedRadio label={t.home_collection_together()}>
                    <input type="radio" name="shipping" value="together">
                </SegmentedRadio>
            </SegmentedRadios>
            <div aria-live="polite">
                for (key, shipping, items, postage, estimate) in [
                    ("split", t.home_collection_two_packages(), 400, 350, 750),
                    ("together", t.home_collection_one_package(), 475, 150, 625),
                ] {
                    let lines = [
                        AmountLine { label: t.home_collection_items(), value: money(items) },
                        AmountLine { label: shipping, value: money(postage) },
                    ];
                    let total = AmountLine { label: t.home_collection_total(), value: money(estimate) };
                    <div data-estimate={key}>
                        <AmountBreakdown lines={&lines} total={&total} />
                    </div>
                }
            </div>
            <p class={Lesson}>{t.home_collection_lesson()}</p>
            <p class={Note}>{t.home_collection_disclaimer()}</p>
        </div>
        <dialog class={(Example, Motion {effect: Effect::Sheet})} aria-labelledby={ShippingTitleId}></dialog>
    }
}

/// The invitation follows the same buyer or seller choice as the headline.
#[component(css = HomePage)]
fn HeroCopy(t: HomeMsg, p: Pilot, variant: Variant, shown: bool) -> impl Render {
    let buyer = variant == Variant::BuyerFirst;
    let (title, description) = if buyer {
        (t.home_collection_buyer_story(), t.home_collection_buyer_plan())
    } else {
        (t.home_collection_seller_story(), t.home_collection_seller_plan())
    };
    let highlights = if buyer {
        [
            (t.home_buyer_hero_highlight_delivered_totals_label(), t.home_buyer_hero_highlight_delivered_totals_value()),
            (t.home_buyer_hero_highlight_shipping_credit_label(), t.home_buyer_hero_highlight_shipping_credit_value()),
            (t.home_buyer_hero_highlight_set_completion_label(), t.home_buyer_hero_highlight_set_completion_value()),
        ]
    } else {
        [
            (t.home_hero_highlight_offers_label(), t.home_hero_highlight_offers_value()),
            (t.home_hero_highlight_low_value_label(), t.home_hero_highlight_low_value_value()),
            (t.home_hero_highlight_launch_label(), t.home_hero_highlight_launch_value()),
        ]
    };
    html! {
        <div class={InvitationCopy} data-variant-invitation={variant.as_str()} hidden={!shown}>
            <div class={SectionHead}>
                <h2 class={SectionTitle}>{title}</h2>
                <p class={Muted}>{description}</p>
            </div>
            <div class={Highlights} role="group" aria-label={p.home_highlights()}>
                for (label, value) in highlights {
                    <div class={Highlight}>
                        <div class={HighlightLabel}>{label}</div>
                        <div class={HighlightValue}>{value}</div>
                    </div>
                }
            </div>
        </div>
    }
}

/// `WaitlistSignupPanel`: the hero's compact form (role as three segments, email) or the full one
/// (role, first priority and consent), with the hidden source fields both send.
#[component(css = HomePage)]
fn SignupPanel<'a>(t: HomeMsg, screen: &'a Screen, panel: Panel) -> impl Render {
    let hero = panel == Panel::Hero;
    let id = if hero { HERO_FORM } else { FINAL_FORM };
    let source = &screen.landing.source;
    let sent = screen.sent.as_ref();
    let mine = sent.filter(|s| s.panel == panel);
    let email = mine.map_or("", |s| s.email.as_str());
    let consent = mine.is_some_and(|s| s.consent);
    let game = screen.landing.game.map(Game::slug);
    let prefill = screen.landing.game.map(|g| g.label(t));
    let count = screen.count.map(plain);
    let email_id = format!("{id}-email");
    let role_id = format!("{id}-role");
    let interest_id = format!("{id}-interest");
    let interest_note_id = format!("{id}-interest-note");
    let consent_id = format!("{id}-consent");
    let consent_note_id = format!("{id}-consent-note");
    let text = |v: &Option<String>| v.clone().unwrap_or_default();
    html! {
        <div class={(Panel, hero.then_some(PanelHero))} id={id} data-panel={panel.as_str()}>
            if let Some(game) = prefill.filter(|_| hero) {
                <p class={Prefill}>
                    <span class={Badge} data-tone="info">{game}</span>
                    <span class={Note}>{t.waitlist_game_prefill()}</span>
                </p>
            }
            if let Some(sent) = sent {
                <div class={Banner} role="alert">
                    <p class={BannerTitle}>{t.waitlist_error_title()}</p>
                    <p class={BannerText}>{&sent.message}</p>
                </div>
            }
            <form
                class={Form}
                method="post"
                action={&source.page_path}
                aria-label={(!hero).then_some(t.waitlist_form_title())}
                data-section={panel.section()}
                on:formdata={handlers::fill(event, target)}
            >
                <input type="hidden" name="panel" value={panel.as_str()}>
                if hero {
                    <SegmentedRadios legend={Legend::Hidden(t.waitlist_hero_intent_label())} width={SegmentedWidth::Fill}>
                        for role in Role::HERO {
                            <SegmentedRadio label={role_label(t, role)}>
                                <input type="radio" name="role" value={role.as_str()} checked={screen.role == role}>
                                <SegmentIcon role={role} />
                            </SegmentedRadio>
                        }
                    </SegmentedRadios>
                }
                <div class={Field}>
                    <label class={Label} for={&email_id}>
                        {t.waitlist_email()}<span class={Required} aria-hidden="true">" *"</span>
                    </label>
                    <input
                        class={Input}
                        id={&email_id}
                        type="email"
                        name="email"
                        required
                        autocomplete="email"
                        placeholder={t.waitlist_email_placeholder()}
                        value={email}
                    >
                </div>
                if let Some(game) = game {
                    <input type="hidden" name="games" value={game}>
                }
                if !hero {
                    <div class={Pair}>
                        <div class={Field}>
                            <label class={Label} for={&role_id}>
                                {t.waitlist_role()}<span class={Required} aria-hidden="true">" *"</span>
                            </label>
                            <select class={Input} id={&role_id} name="role" required>
                                for role in Role::ALL {
                                    <option value={role.as_str()} selected={screen.role == role}>
                                        match role {
                                            Role::Both => { {t.waitlist_role_both()} }
                                            Role::Buy => { {t.waitlist_role_buy()} }
                                            Role::Sell => { {t.waitlist_role_sell()} }
                                        }
                                    </option>
                                }
                            </select>
                        </div>
                        <div class={Field}>
                            <label class={Label} for={&interest_id}>
                                {t.waitlist_interests()}<span class={Required} aria-hidden="true">" *"</span>
                            </label>
                            <select
                                class={Input}
                                id={&interest_id}
                                name="interests"
                                required
                                aria-describedby={&interest_note_id}
                            >
                                for interest in Interest::ALL {
                                    <option value={interest.as_str()} selected={screen.interest == interest}>
                                        match interest {
                                            Interest::LowFees => { {t.waitlist_interest_low_seller_fees()} }
                                            Interest::BulkListing => { {t.waitlist_interest_bulk_listing()} }
                                            Interest::SetCompletion => { {t.waitlist_interest_set_completion()} }
                                            Interest::PricingTools => { {t.waitlist_interest_pricing_tools()} }
                                            Interest::Shipping => { {t.waitlist_interest_efficient_shipping()} }
                                        }
                                    </option>
                                }
                            </select>
                            <p class={Hint} id={&interest_note_id}>{t.waitlist_interests_description()}</p>
                        </div>
                    </div>
                    <div class={Check}>
                        <input
                            id={&consent_id}
                            type="checkbox"
                            name="marketing_consent"
                            value="yes"
                            checked={consent}
                            aria-describedby={&consent_note_id}
                        >
                        <label class={Label} for={&consent_id}>{t.waitlist_marketing_consent()}</label>
                    </div>
                    <p class={Hint} id={&consent_note_id}>{t.waitlist_marketing_consent_description()}</p>
                }
                <input type="text" name="website" tabindex="-1" autocomplete="off" aria-hidden="true" hidden>
                <input type="hidden" name="page_path" value={&source.page_path}>
                <input type="hidden" name="referrer" value="">
                <input type="hidden" name="utm_source" value={text(&source.utm_source)}>
                <input type="hidden" name="utm_medium" value={text(&source.utm_medium)}>
                <input type="hidden" name="utm_campaign" value={text(&source.utm_campaign)}>
                <input type="hidden" name="utm_content" value={text(&source.utm_content)}>
                <input type="hidden" name="utm_term" value={text(&source.utm_term)}>
                <input type="hidden" name="referred_by_signup_id" value={text(&source.referred_by)}>
                <button class={(Button, Primary, Block, (!hero).then_some(ButtonLarge))} type="submit">
                    {t.waitlist_submit()}
                    <KitIcon glyph={glyphs::CHEVRON_RIGHT} />
                </button>
                if hero {
                    <p class={Note}>{t.waitlist_compact_description()}</p>
                    <p class={Note}>{t.waitlist_implied_consent()}</p>
                    if let Some(count) = &count {
                        <p class={Counter}>
                            <Icon name={IconName::Users} />
                            {t.waitlist_counter_label(count)}
                        </p>
                    }
                } else {
                    <p class={Note}>{t.waitlist_no_commitment()}</p>
                }
            </form>
        </div>
    }
}

/// The hero segments' words (`heroIntentItems`).
fn role_label(t: HomeMsg, role: Role) -> &'static str {
    match role {
        Role::Sell => t.waitlist_hero_intent_sell(),
        Role::Buy => t.waitlist_hero_intent_buy(),
        Role::Both => t.waitlist_hero_intent_both(),
    }
}

/// The hero segments' icons (`heroIntentItems`).
#[component(css = HomePage)]
fn SegmentIcon(role: Role) -> impl Render {
    let name = match role {
        Role::Sell => IconName::Store,
        Role::Buy => IconName::Cart,
        Role::Both => IconName::Users,
    };
    html! { <Icon name={name} /> }
}

/// `GameRosterSection`: each game links to the hero's form with the game chosen.
#[component(css = HomePage)]
fn Roster<'a>(t: HomeMsg, screen: &'a Screen) -> impl Render {
    html! {
        <section
            class={(Section, Surface { elevation: Elevation::Editorial })}
            data-section="game_roster"
            aria-labelledby="game-roster"
        >
            <div class={SectionHead}>
                <h2 class={SectionTitle} id="game-roster">{t.home_game_roster_title()}</h2>
                <p class={Muted}>{t.home_game_roster_description()}</p>
            </div>
            <div class={RosterGrid}>
                for game in Game::ROSTER {
                    <a
                        class={(Button, ButtonLarge, if screen.landing.game == Some(game) { Primary } else { Secondary })}
                        href={screen.landing.roster_href(game)}
                        data-cta="game_roster"
                        data-target={game.slug()}
                    >
                        {game.roster_label(t)}
                    </a>
                }
            </div>
        </section>
    }
}

/// `OpenOffersSection`: the sample offer and the three steps.
#[component(css = HomePage)]
fn OpenOffers(t: HomeMsg) -> impl Render {
    let steps = [t.home_open_offers_step_post(), t.home_open_offers_step_accept(), t.home_open_offers_step_checkout()];
    html! {
        <section
            class={(Section, Surface { elevation: Elevation::Process })}
            id="open-offers"
            data-section="open_offers"
            aria-labelledby="open-offers-title"
        >
            <div class={SectionHead}>
                <h2 class={SectionTitle} id="open-offers-title">{t.home_open_offers_title()}</h2>
            </div>
            <div class={TwoColumns}>
                <div class={Card}>
                    <div class={OfferHead}>
                        <div>
                            <h3 class={CardTitle}>{t.home_open_offers_after_offer_card_title()}</h3>
                            <p class={Note}>{t.home_open_offers_after_offer_card_status()}</p>
                        </div>
                        <p class={Amount}>{t.home_open_offers_after_offer_card_amount()}</p>
                    </div>
                    <p class={Note}>{t.home_open_offers_after_offer_card_details()}</p>
                </div>
                <ol class={Steps}>
                    for (index, step) in steps.iter().enumerate() {
                        <li class={Step}>
                            <span class={StepNumber} aria-hidden="true">{index + 1}</span>
                            <span class={Muted}>{*step}</span>
                        </li>
                    }
                </ol>
            </div>
        </section>
    }
}

/// `FeeComparisonSection`: what a seller keeps on a $10 card here, on TCGplayer and on eBay, how
/// it was worked out, and the full comparison.
#[component(css = HomePage)]
fn Fees<'a>(t: HomeMsg, screen: &'a Screen) -> impl Render {
    html! {
        <section
            class={(Section, Surface { elevation: Elevation::Outlined })}
            data-section="fee_comparison"
            aria-labelledby="fee-comparison"
        >
            <div class={SectionHead}>
                <h2 class={SectionTitle} id="fee-comparison">{t.home_seller_economics_comparison_title()}</h2>
            </div>
            <div class={TableBox}>
                <table class={Table}>
                    <thead>
                        <tr>
                            <th scope="col">{t.home_seller_economics_comparison_column_metric()}</th>
                            <th scope="col">{t.home_seller_economics_comparison_column_chase_sets()}</th>
                            <th scope="col">{t.home_seller_economics_comparison_column_tcgplayer()}</th>
                            <th scope="col">{t.home_seller_economics_comparison_column_ebay()}</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr>
                            <th scope="row">{t.home_seller_economics_comparison_row_you_keep_label()}</th>
                            <td>
                                <span class={(Badge, Solid)} data-tone="success">
                                    {t.home_seller_economics_comparison_row_you_keep_chase_sets()}
                                </span>
                            </td>
                            <td>{t.home_seller_economics_comparison_row_you_keep_tcgplayer()}</td>
                            <td>{t.home_seller_economics_comparison_row_you_keep_ebay()}</td>
                        </tr>
                    </tbody>
                </table>
            </div>
            <details
                class={Disclosure}
                data-section="fee_comparison"
                data-target="fee_comparison_source_note"
                on:toggle={handlers::disclosed(target)}
            >
                <summary class={Summary}>
                    {t.home_disclosure_how_calculated()}
                    <Icon name={IconName::ChevronDown} />
                </summary>
                <p class={DisclosureBody}>{t.home_seller_economics_comparison_source_note()}</p>
            </details>
            <div>
                <a
                    class={(Button, Secondary)}
                    href={crate::compare::Competitor::Tcgplayer.path()}
                    data-cta="fee_comparison"
                    data-target="compare_tcgplayer"
                >
                    {t.home_seller_economics_comparison_compare_link()}
                </a>
            </div>
        </section>
    }
}

/// `FoundersOfferSection`.
#[component(css = HomePage)]
fn Founders<'a>(t: HomeMsg, screen: &'a Screen) -> impl Render {
    html! {
        <section
            class={(Section, Surface { elevation: Elevation::Editorial })}
            data-section="founders_offer"
            aria-labelledby="founders-offer"
        >
            <div class={SectionHead}>
                <h2 class={SectionTitle} id="founders-offer">{t.home_founders_offer_title()}</h2>
                <p class={Muted}>{t.home_founders_offer_description()}</p>
            </div>
            <div>
                <a
                    class={(Button, Secondary)}
                    href={crate::app::url::Founders.href()}
                    data-cta="founders_offer"
                    data-target="founders_terms"
                >
                    {t.home_founders_offer_action()}
                </a>
            </div>
        </section>
    }
}

/// `FinalCtaSection`: the pitch, the founder's byline, Discord and the founders' terms, beside the
/// full form.
#[component(css = HomePage)]
fn FinalCta<'a>(t: HomeMsg, screen: &'a Screen) -> impl Render {
    let byline = t
        .home_final_cta_byline(crate::text::home_msg::HomeFinalCtaByline {
            name: t.home_founder_story_name(),
            role: t.home_founder_story_role(),
        })
        .to_string();
    html! {
        <section class={(Section, Surface { elevation: Elevation::Spotlight })} data-section="final_cta">
            <div class={TwoColumns}>
                <div class={Pitch}>
                    <h2 class={SectionTitle}>{t.home_final_cta_title()}</h2>
                    <p class={Muted}>{t.home_final_cta_description()}</p>
                    <p class={Note}>{&byline}</p>
                    <div class={Actions}>
                        if let Some(discord) = &screen.discord {
                            <a
                                class={(Button, ButtonLarge, Secondary)}
                                href={discord}
                                target="_blank"
                                rel="noopener noreferrer"
                                data-cta="final_cta"
                                data-target="discord"
                            >
                                <Icon name={IconName::Message} />
                                {t.home_discord_cta()}
                            </a>
                        }
                        <a
                            class={(Button, ButtonLarge, Secondary)}
                            href={crate::app::url::Founders.href()}
                            data-cta="final_cta"
                            data-target="founders_terms"
                        >
                            {t.home_founders_offer_action()}
                        </a>
                    </div>
                </div>
                <SignupPanel t={t} screen={screen} panel={Panel::Final} />
            </div>
        </section>
    }
}

/// `FaqPreview`: the four questions the structured data answers, folded, and every FAQ.
#[component(css = HomePage)]
fn Faq<'a>(t: HomeMsg, screen: &'a Screen) -> impl Render {
    let entries = crate::home::faq(t, &screen.preview);
    html! {
        <section class={(Section, Surface { elevation: Elevation::Flush })} data-section="faq" aria-labelledby="landing-faq">
            <div class={SectionHead}>
                <h2 class={SectionTitle} id="landing-faq">{t.faq_title()}</h2>
                <p class={Muted}>{t.faq_description()}</p>
            </div>
            <div class={Group}>
                for (value, question, answer) in entries.iter() {
                    <details class={GroupItem} data-faq={*value}>
                        <summary class={Summary}>
                            {*question}
                            <Icon name={IconName::ChevronDown} />
                        </summary>
                        <p class={DisclosureBody}>{answer}</p>
                    </details>
                }
            </div>
            <div>
                <a
                    class={(Button, Secondary)}
                    href={crate::app::url::help::HelpArticle { category: "getting-started", slug: "frequently-asked-questions" }}
                    data-cta="faq"
                    data-target="faq"
                >
                    {t.faq_all()}
                </a>
            </div>
        </section>
    }
}

/// `StickyWaitlistCtas`: a bar at the bottom of a phone, and one at the top of a wider screen,
/// while the hero's form is out of view (the top one hides over the full form). Hidden until the
/// script shows them.
#[component(css = HomePage)]
fn Sticky(t: HomeMsg) -> impl Render {
    let to = format!("#{FINAL_FORM}");
    html! {
        <div class={StickyBottom} data-sticky="mobile" hidden>
            <span class={StickyLabel}>{t.home_sticky_cta_label()}</span>
            <a class={(Button, Primary, Block)} href={&to} data-cta="mobile_sticky" data-target="waitlist_form_final">
                <Icon name={IconName::Rocket} />
                {t.home_sticky_cta_action()}
            </a>
        </div>
        <div class={StickyTop} data-sticky="desktop" hidden>
            <div class={StickyInner}>
                <Brand t={t} id="chase-logo-sticky" />
                <a class={(Button, Primary)} href={&to} data-cta="desktop_sticky" data-target="waitlist_form_final">
                    <Icon name={IconName::Rocket} />
                    {t.home_sticky_cta_action()}
                </a>
            </div>
        </div>
    }
}

/// `BrandLink`: the logo and the name, home.
#[component(css = HomePage)]
pub fn Brand<'a>(t: HomeMsg, id: &'a str) -> impl Render {
    html! {
        <a class={Brand} href={crate::app::url::files::Home} aria-label={t.brand()}>
            <BrandMark gradient_id={id} />
            <span>{t.brand()}</span>
        </a>
    }
}

#[derive(Id)]
struct AppearanceId;
#[derive(Id)]
struct PickerId;

/// Draw again on navigation so the preference form always returns to the displayed page.
#[component(css = HomePage)]
pub fn HomeNav(t: HomeMsg) -> impl Render {
    let back = platform::session::Appearance::return_to();
    html! {
        <nav class={(Nav, Motion { effect: Effect::Controls })}>
            <Brand t={t} id="chase-logo-nav" />
            <AppearancePicker t={t} back={&back} current={platform::session::ColorMode::current()} saved={false} />
            <a
                class={(Button, Primary, Small)}
                href={crate::app::url::files::Home.at(WaitlistFormId)}
                data-cta="nav"
                data-target="waitlist_form"
                on:click={handlers::cta(target)}
            >
                <span class={FullLabel}>{t.nav_waitlist()}</span>
                <span class={ShortLabel}>{t.home_collection_access()}</span>
            </a>
        </nav>
    }
}

/// Patch only the picker so choosing a theme preserves unfinished forms and comparisons.
#[component(css = HomePage)]
pub fn AppearancePicker<'a>(t: HomeMsg, back: &'a str, current: platform::session::ColorMode, saved: bool) -> impl Patch {
    use platform::session::ColorMode;
    let f = crate::home::AppearanceForm::FIELDS;
    let choices = [
        (ColorMode::Dark, t.home_collection_theme_dark()),
        (ColorMode::Light, t.home_collection_theme_light()),
        (ColorMode::System, t.home_collection_theme_system()),
    ];
    html! {
        <div id={PickerId} data-saved={saved.then_some(current.as_str())} on:connect={handlers::applied(target)}>
            <button
                type="button"
                class={Appearance}
                popovertarget={AppearanceId}
                aria-label={t.home_collection_theme()}
                title={t.home_collection_theme()}
            ></button>
            <form
                id={AppearanceId}
                class={(Choices, Motion { effect: Effect::Pop })}
                popover="auto"
                method="post"
                action={crate::app::url::files::Appearance}
                data-patch
                aria-label={t.home_collection_theme()}
            >
                <input type="hidden" name={f.return_to} value={back}>
                <strong>{t.home_collection_theme()}</strong>
                for (mode, label) in choices {
                    <button
                        type="submit"
                        name={f.choice}
                        value={mode.as_str()}
                        aria-pressed={if current == mode { "true" } else { "false" }}
                    >
                        <span data-mode={mode.as_str()}></span>
                        {label}
                        if current == mode { <KitIcon glyph={glyphs::CHECK} /> }
                    </button>
                }
            </form>
        </div>
    }
}

/// A public page's link: here when this app serves the page, else on public-web; a link
/// elsewhere as it is.
pub fn public_href(web: &str, href: &str) -> String {
    if !href.starts_with('/') || href.starts_with("//") {
        return href.to_owned();
    }
    let path = href.split(['?', '#']).next().unwrap_or(href);
    let ours = path == "/" || crate::policy::serves(path) || crate::help::serves(path) || crate::compare::serves(path);
    if ours { href.to_owned() } else { format!("{web}{href}") }
}

/// The shell's footer: the policies, the help center and Contact. The policy documents, the help
/// center, the fees, the press sheet, Contact and the compare pages are this app's pages.
#[component(css = HomePage)]
pub fn HomeFooter<'a>(t: HomeMsg, web: &'a str) -> impl Render {
    let href = |path: &str| public_href(web, path);
    let links = [
        ("/help", t.nav_help()),
        ("/terms", t.nav_terms()),
        ("/privacy", t.nav_privacy()),
        ("/refunds-and-returns", t.nav_refunds()),
        ("/order-protection", t.nav_buyer_protection()),
        ("/sales-fees", t.nav_seller_fees()),
        ("/founders", t.nav_founders_terms()),
        ("/seller-agreement", t.info_seller_agreement()),
        ("/payments-terms", t.info_payments_terms()),
        ("/authenticity-terms", t.info_authenticity_terms()),
        ("/agent-terms", t.info_agent_terms()),
        ("/press", t.nav_press()),
        ("/contact", t.nav_contact()),
    ];
    html! {
        <footer class={Footer}>
            <p class={FooterTitle}>{t.footer_title()}</p>
            <ul class={FooterLinks}>
                for (path, label) in links {
                    <li><a href={href(path)}>{label}</a></li>
                }
            </ul>
            <p class={Note}>{t.footer_description()}</p>
        </footer>
    }
}

/// `PromoBar`: the titled messages, one at a time. Without script the first shows; with it they
/// turn every seven seconds (not when the visitor prefers less motion) and the controls work.
#[component(css = HomePage)]
pub fn PromoBar<'a>(p: Pilot, promos: &'a [Promo], web: &'a str) -> impl Render {
    let several = promos.len() > 1;
    let count = format!("1/{}", promos.len());
    html! {
        <section
            class={Promo}
            aria-label={p.promo_label()}
            data-tone={promos.first().map_or("info", |m| tone(m.tone))}
            on:connect={handlers::promos(target, signal)}
            on:click={handlers::promo(event, target)}
        >
            <div class={PromoMessages}>
                for (index, message) in promos.iter().enumerate() {
                    <div class={PromoMessage} data-promo={index} data-tone={tone(message.tone)} hidden={index > 0}>
                        <span class={PromoIcon}>
                            match message.tone {
                                Tone::Success => { <Icon name={IconName::Check} /> }
                                Tone::Warning => { <Icon name={IconName::Warning} /> }
                                Tone::Info => { <Icon name={IconName::Info} /> }
                            }
                        </span>
                        <div class={PromoText}>
                            <p class={PromoTitle}>{&message.title}</p>
                            if let Some(description) = &message.description {
                                <p class={PromoDescription}>{description}</p>
                            }
                        </div>
                        if let (Some(href), Some(label)) = (&message.href, &message.link_label) {
                            <a
                                class={(Button, Secondary, Small)}
                                href={public_href(web, href)}
                            >
                                {label}
                                <Icon name={IconName::ChevronRight} />
                            </a>
                        }
                    </div>
                }
            </div>
            if several {
                <div class={PromoControls} hidden>
                    <button class={IconButton} type="button" data-promo-step="-1" aria-label={p.promo_previous()}>
                        <Icon name={IconName::ChevronLeft} />
                    </button>
                    <span class={PromoCount} aria-live="polite">{&count}</span>
                    <button class={IconButton} type="button" data-promo-step="1" aria-label={p.promo_next()}>
                        <Icon name={IconName::ChevronRight} />
                    </button>
                    <button
                        class={IconButton}
                        type="button"
                        data-promo-pause=""
                        aria-label={p.promo_pause()}
                        data-pause={p.promo_pause()}
                        data-resume={p.promo_resume()}
                    >
                        <Icon name={IconName::Pause} />
                    </button>
                </div>
            }
        </section>
    }
}

fn tone(tone: Tone) -> &'static str {
    match tone {
        Tone::Info => "info",
        Tone::Success => "success",
        Tone::Warning => "warning",
    }
}

/// The design system's icons the page draws (lucide's, as `Icon` draws them).
#[derive(Clone, Copy)]
pub enum IconName {
    Rocket,
    Store,
    Cart,
    Users,
    Message,
    ChevronDown,
    ChevronLeft,
    ChevronRight,
    Pause,
    Check,
    Info,
    Warning,
}

#[component(css = HomePage)]
pub(crate) fn Icon(name: IconName) -> impl Render {
    let glyph = match name {
        IconName::Rocket => glyphs::ROCKET,
        IconName::Store => glyphs::STORE,
        IconName::Cart => glyphs::CART,
        IconName::Users => glyphs::USERS,
        IconName::Message => glyphs::MESSAGE,
        IconName::ChevronDown => glyphs::CHEVRON_DOWN,
        IconName::ChevronLeft => glyphs::CHEVRON_LEFT,
        IconName::ChevronRight => glyphs::CHEVRON_RIGHT,
        IconName::Pause => glyphs::PAUSE,
        IconName::Check => glyphs::CHECK,
        IconName::Info => glyphs::INFO,
        IconName::Warning => glyphs::WARNING,
    };
    html! { <span class={Icon}><KitIcon glyph={glyph} /></span> }
}

#[cfg(test)]
mod tests {
    use super::{foil, plain};

    #[test]
    fn the_foil_word_is_one_whole_word() {
        assert_eq!(foil("The marketplace that works", "marketplace"), Some(("The ", "marketplace", " that works")));
        assert_eq!(foil("marketplaces", "marketplace"), None);
        assert_eq!(foil("cards and cards", "cards"), None, "twice is no foil");
        assert_eq!(plain(1200.0), "1200");
    }
}
