//! Waitlist (`WaitlistAdminPage`). Top to bottom: the header with Export CSV, the signups by role,
//! the invite waves' fill, the filters (one column on a phone, then two, then all in a row) and the
//! signups, which stack on a phone, a row a block of labelled lines.
use corten::{
    i18n::{DateStyle, TimeStyle, parse_timestamp},
    prelude::*,
};
use platform::{
    buttons::outline,
    heading::{Eyebrow, HeadRow, HeadStack, PageTitle, PartTitle},
    numeric_value::{MoneyDisplay, StatValue},
    search::{SearchBox, SearchGlyph},
    ui::{
        badge::BadgeTone,
        stats::{Stat, StatTone, Stats as KitStats, StatsSurface},
        table::{CellLabel, Table as KitTable, TableLayout},
    },
};

use crate::{
    growth::waitlist::{INTERESTS, ROLES, WaitlistScreen, Wave, url},
    text::{Gro, gro::AdminWaveFillValue},
    views::toned,
};

fn when(t: Gro, at: &str) -> String {
    parse_timestamp(at).map_or_else(|| at.to_owned(), |when| t.date_time(when, DateStyle::Medium, TimeStyle::Short).to_string())
}

/// A role's words (admin-web's `roleLabel`), or the API's value.
pub fn role(t: Gro, value: &str) -> String {
    match value {
        "buy" => t.role_buy().to_owned(),
        "sell" => t.role_sell().to_owned(),
        "both" => t.role_both().to_owned(),
        other => other.to_owned(),
    }
}

/// An interest's words (admin-web's `interestLabel`), or the API's value.
pub fn interest(t: Gro, value: &str) -> String {
    match value {
        "low-sales-fees" => t.interest_low_seller_fees().to_owned(),
        "bulk-listing" => t.interest_bulk_listing().to_owned(),
        "set-completion" => t.interest_set_completion().to_owned(),
        "pricing-tools" => t.interest_pricing_tools().to_owned(),
        "efficient-shipping" => t.interest_efficient_shipping().to_owned(),
        other => other.to_owned(),
    }
}

/// Two counts and their words are a sentence, not a figure.
fn admitted(t: Gro, wave: &Wave) -> MoneyDisplay {
    let counts = AdminWaveFillValue { admitted_count: wave.admitted_count, capacity: wave.capacity };
    MoneyDisplay::Fallback(t.admin_wave_fill_value(counts).to_string())
}

#[component(css = WaitlistPage)]
fn Figure<'a>(label: &'a str, value: MoneyDisplay) -> impl Render {
    html! { <Stat label={label} value={html! { <StatValue value={&value} /> }} note="" tone={StatTone::Neutral} /> }
}

#[component(css)]
pub fn WaitlistPage<'a>(t: Gro, screen: &'a WaitlistScreen) -> impl Render {
    let m = &screen.metrics;
    let chosen = &screen.chosen;
    let f = url::Filters::FIELDS;
    let export = url::Export { filters: chosen.filters() };
    let roles = [("all", t.admin_all_roles().to_owned())].into_iter().chain(ROLES.map(|r| (r, role(t, r))));
    let interests = [("all", t.admin_all_interests().to_owned())].into_iter().chain(INTERESTS.map(|i| (i, interest(t, i))));
    let sorts = [("updated", t.admin_sort_updated()), ("referrals", t.admin_sort_referrals())];
    html! {
        <div class={Page}>
            <header class={HeadRow {}}>
                <div class={HeadStack {}}>
                    <p class={Eyebrow {}}>{t.admin_eyebrow()}</p>
                    <h1 class={PageTitle {}}>{t.admin_title()}</h1>
                    <p class={Muted}>{t.admin_description()}</p>
                </div>
                <div class={Actions}>
                    <a class={outline()} href={export}>{t.admin_export()}</a>
                </div>
            </header>
            <dl class={KitStats { surface: StatsSurface::Cards }}>
                <Figure label={t.admin_total()} value={t.number(m.total_count).to_string().into()} />
                <Figure label={t.role_buy()} value={t.number(m.buy_count).to_string().into()} />
                <Figure label={t.role_sell()} value={t.number(m.sell_count).to_string().into()} />
                <Figure label={t.role_both()} value={t.number(m.both_count).to_string().into()} />
            </dl>
            <section class={Card} aria-labelledby="wl-waves">
                <div>
                    <h2 class={PartTitle {}} id="wl-waves">{t.admin_wave_fill_title()}</h2>
                    <p class={Muted}>{t.admin_wave_fill_description()}</p>
                </div>
                <dl class={KitStats { surface: StatsSurface::Cards }}>
                    for wave in &m.wave_fill {
                        <Figure
                            label={&t.admin_wave_fill_wave(wave.wave_number).to_string()}
                            value={admitted(t, wave)}
                        />
                    }
                </dl>
            </section>
            <section class={Card} aria-labelledby="wl-filters">
                <h2 class={PartTitle {}} id="wl-filters">{t.admin_filters()}</h2>
                <form class={Filters} method="get" action={url::Waitlist::default()}>
                    <label class={Field}>
                        <span>{t.admin_search()}</span>
                        <span class={SearchBox {}}>
                            <SearchGlyph />
                            <input type="search" name={f.search} value={&chosen.search}>
                        </span>
                    </label>
                    <label class={Field}>
                        <span>{t.admin_role()}</span>
                        <select name={f.role}>
                            for (value, words) in roles {
                                <option value={value} selected={chosen.role == value}>{words}</option>
                            }
                        </select>
                    </label>
                    <label class={Field}>
                        <span>{t.admin_interest()}</span>
                        <select name={f.interest}>
                            for (value, words) in interests {
                                <option value={value} selected={chosen.interest == value}>{words}</option>
                            }
                        </select>
                    </label>
                    <label class={Field}>
                        <span>{t.admin_sort()}</span>
                        <select name={f.sort}>
                            for (value, words) in sorts {
                                <option value={value} selected={chosen.sort == value}>{words}</option>
                            }
                        </select>
                    </label>
                    <button type="submit" class={outline()}>{t.admin_apply_filters()}</button>
                </form>
            </section>
            <section class={Card} aria-labelledby="wl-signups">
                <h2 class={PartTitle {}} id="wl-signups">{t.admin_signups()}</h2>
                if screen.signups.items.is_empty() {
                    <div class={Nothing}>
                        <p class={Strong}>{t.admin_empty_title()}</p>
                        <p class={Muted}>{t.admin_empty_description()}</p>
                    </div>
                } else {
                    <div class={crate::views::TableSheet::PLAIN}>
                        <KitTable layout={TableLayout::Stack}>
                            <table class={Table}>
                                <thead>
                                    <tr>
                                        <th scope="col">{t.admin_updated()}</th>
                                        <th scope="col">{t.admin_email()}</th>
                                        <th scope="col">{t.admin_role()}</th>
                                        <th scope="col">{t.admin_interests()}</th>
                                        <th scope="col">{t.admin_referrals()}</th>
                                        <th scope="col">{t.admin_referred()}</th>
                                        <th scope="col">{t.admin_source()}</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    for item in &screen.signups.items {
                                        <tr>
                                            <td>
                                                <CellLabel>{t.admin_updated()}</CellLabel>
                                                {when(t, &item.updated_at)}
                                            </td>
                                            <td class={Words}>
                                                <CellLabel>{t.admin_email()}</CellLabel>
                                                {&item.email}
                                            </td>
                                            <td>
                                                <CellLabel>{t.admin_role()}</CellLabel>
                                                <span class={toned(BadgeTone::Info)}>{role(t, &item.role)}</span>
                                            </td>
                                            <td>
                                                <CellLabel>{t.admin_interests()}</CellLabel>
                                                <span class={Pills}>
                                                    for value in &item.interests {
                                                        <span class={toned(BadgeTone::Neutral)}>{interest(t, value)}</span>
                                                    }
                                                </span>
                                            </td>
                                            <td>
                                                <CellLabel>{t.admin_referrals()}</CellLabel>
                                                if item.referral_count > 0 {
                                                    <span class={toned(BadgeTone::Success)}>
                                                        {t.number(item.referral_count).to_string()}
                                                    </span>
                                                } else {
                                                    "0"
                                                }
                                            </td>
                                            <td>
                                                <CellLabel>{t.admin_referred()}</CellLabel>
                                                {if item.referred_by_signup_id.is_some() { t.admin_referred_yes() } else { "" }}
                                            </td>
                                            <td class={Words}>
                                                <CellLabel>{t.admin_source()}</CellLabel>
                                                {item.source()}
                                            </td>
                                        </tr>
                                    }
                                </tbody>
                            </table>
                        </KitTable>
                    </div>
                }
                <p class={Muted}>
                    {t.admin_count_summary(crate::text::gro::AdminCountSummary { count: screen.signups.count, total: screen.signups.total })}
                </p>
            </section>
        </div>
    }
}
