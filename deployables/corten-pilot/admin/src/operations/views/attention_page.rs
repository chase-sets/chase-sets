//! admin-web's `OperationsAttentionQueuePage`: the header, the stream's status, the four counts,
//! the sources the API could not read, and a row per item with its severity, its words, its
//! source, how long it has waited, its deadline and Open, which goes to the admin-web page that
//! resolves it. On a phone the counts are two by two and each row is a card, each cell under its
//! heading (admin-web's `DataTable` does the same).
use corten::{
    i18n::{DateStyle, TimeStyle, parse_timestamp},
    prelude::*,
};

use platform::callout::Callout;
use platform::{
    glyphs,
    heading::{PageTitle, PartTitle, SubTitle},
    surface::{Elevation, Surface},
    ui::{
        badge::BadgeTone,
        icon::Icon,
        motion::{Effect, Motion},
        stats::{Stat, StatTone, Stats as KitStats, StatsSurface},
    },
};

use super::ids;
use crate::{
    operations::{
        api::{Item, Queue, Severity, SourceHealth},
        open_href, url,
    },
    text::{Ops, Pilot, snake_case},
    views::{LiveStatus, LiveWords, toned},
};

/// The queue's words for its stream's status (admin-web's `ConnectionStatusIndicator` labels).
fn live_words(t: Ops) -> LiveWords {
    LiveWords {
        live: t.attention_connection_live(),
        connecting: t.attention_connection_connecting(),
        stale_since: t.js().attention_connection_stale_since(),
        stale: t.attention_connection_stale_since("").to_string(),
        stale_description: t.attention_connection_stale_description(),
        // admin-web's indicator has no button: its words say to reload.
        reload: None,
        date: t.js().date_time(DateStyle::Medium, TimeStyle::Short),
    }
}

#[component(css)]
pub fn AttentionPage<'a>(t: Ops, p: Pilot, queue: &'a Queue) -> impl Render {
    let words = live_words(t);
    let live = url::AttentionLive.href();
    let page = url::Attention.href();
    html! {
        <header class={(Mast, Surface { elevation: Elevation::Editorial })}>
            <p class={Eyebrow}>
                <Icon glyph={glyphs::SHIELD} />
                {t.attention_eyebrow()}
            </p>
            <h1 class={PageTitle {}}>{t.attention_title()}</h1>
            <div class={StackArt} aria-hidden="true"><Icon glyph={glyphs::BELL} /></div>
        </header>
        <LiveStatus words={&words} id={ids::LIVE} src={&live} reload={&page} kept={&[]}>
            {queue_body(t, p, queue)}
        </LiveStatus>
        <p class={Intro}>{t.attention_description()}</p>
    }
}

/// The counts, the sources the API could not read, and the items: the part each change draws again.
pub fn queue_body<'a>(t: Ops, p: Pilot, queue: &'a Queue) -> impl Render + 'a {
    html! {
        <div id={ids::QUEUE}>
            <QueueParts t={t} p={p} queue={queue} />
        </div>
    }
}

/// A source's name, or its id for a source the page does not know.
fn source(t: Ops, id: &str) -> &str {
    match id {
        "projection-poison-event" => t.attention_source_projection_poison_event(),
        "projection-blocked-stream" => t.attention_source_projection_blocked_stream(),
        "wake-stalled-job" => t.attention_source_wake_stalled_job(),
        "support-request-deadline" => t.attention_source_support_request_deadline(),
        "platform-feedback-unreviewed" => t.attention_source_platform_feedback_unreviewed(),
        "reported-content-response" => t.attention_source_reported_content_response(),
        "order-payment-overdue" => t.attention_source_order_payment_overdue(),
        other => other,
    }
}

/// Why a source could not be read, in words, and the API's own text when the page has no words for
/// it: it can be any error's message, which an operator may need to pass on.
fn reason(t: Ops, p: Pilot, health: &SourceHealth) -> (&'static str, Option<&str>) {
    match health.reason.as_deref().unwrap_or("").trim() {
        "wake status unavailable" => (t.projections_wake_unavailable_description(), None),
        "source returned a non-conforming item" => (p.attention_reason_unreadable(), None),
        "not-mounted" => (p.attention_reason_not_mounted(), None),
        "source unavailable" | "" => (p.attention_reason_failed(), None),
        other => (p.attention_reason_unknown(), Some(other)),
    }
}

/// A time the API sent, as admin-web's `formatDateTime` writes it (`May 4, 2026, 3:00 PM UTC`), or
/// the text itself when it is not a time.
fn when(t: Ops, at: &str) -> String {
    match parse_timestamp(at) {
        Some(at) => t.date_time(at, DateStyle::Medium, TimeStyle::Short).to_string(),
        None => at.to_owned(),
    }
}

/// An item's words: its code's message with the API's arguments (`t(\`${routeKey}.summary.${code}\`, params)`),
/// or its source's name when the catalog has no such message or an argument is missing.
fn summary(t: Ops, item: &Item) -> String {
    let key = format!("attention.summary.{}", snake_case(&item.summary.code));
    match t.by_key(&key, &item.summary.params) {
        Some(message) => message.to_string(),
        None => source(t, &item.source).to_owned(),
    }
}

#[component(css = AttentionPage)]
fn QueueParts<'a>(t: Ops, p: Pilot, queue: &'a Queue) -> impl Render {
    let counts = &queue.rollup;
    let stats = [
        (t.attention_stat_total(), counts.total, StatTone::Neutral),
        (t.attention_stat_critical(), counts.by_severity.critical, StatTone::Destructive),
        (t.attention_stat_warning(), counts.by_severity.warning, StatTone::Warning),
        (t.attention_stat_info(), counts.by_severity.info, StatTone::Info),
    ];
    let unavailable: Vec<&SourceHealth> = queue.sources.iter().filter(|s| s.unavailable()).collect();
    let head = [
        t.attention_column_severity(),
        t.attention_column_item(),
        t.attention_column_source(),
        t.attention_column_waited(),
        t.attention_column_due(),
        t.attention_column_action(),
    ];
    html! {
        <dl class={(KitStats { surface: StatsSurface::Plain }, Counts)}>
            for (label, value, tone) in &stats {
                <Stat label={label} value={*value} note="" tone={if *value == 0 { StatTone::Neutral } else { *tone }} />
            }
        </dl>
        let incomplete = queue.degraded || !unavailable.is_empty();
        if incomplete {
            <section class={Part} aria-labelledby="attention-degraded-title">
                <div class={(Callout::DANGER, Degraded)} role="status">
                    <h2 class={(SubTitle {}, Heading)} id="attention-degraded-title">
                        <Icon glyph={glyphs::WARNING} />
                        {t.attention_degraded_title()}
                    </h2>
                    <p class={Muted}>{t.attention_degraded_description()}</p>
                    for health in &unavailable {
                        let (words, code) = reason(t, p, health);
                        <p>
                            {t.attention_source_unavailable(crate::text::ops::AttentionSourceUnavailable { source: source(t, &health.id), reason: words })}
                            if let Some(code) = code {
                                " "
                                <small class={Code}>{p.attention_reason_code(code)}</small>
                            }
                        </p>
                    }
                </div>
            </section>
        }
        if !queue.items.is_empty() || !incomplete {
            <section
                class={(Part, Surface { elevation: Elevation::Process }, Motion { effect: Effect::Controls })}
                data-surface-role="operations-queue"
                aria-labelledby="attention-queue-title"
            >
                <h2 class={PartTitle {}} id="attention-queue-title">{t.attention_queue_title()}</h2>
                if queue.items.is_empty() {
                    <div class={Empty}>
                        <p class={EmptyTitle}>{t.attention_empty_title()}</p>
                        <p class={Muted}>{t.attention_empty_description()}</p>
                    </div>
                } else {
                    <div class={Scroll}>
                        <table class={Table}>
                            <thead>
                                <tr>
                                    for heading in &head {
                                        <th scope="col">{*heading}</th>
                                    }
                                </tr>
                            </thead>
                            <tbody>
                                for (index, item) in queue.items.iter().enumerate() {
                                    <Row t={t} item={item} head={&head} index={index} />
                                }
                            </tbody>
                        </table>
                    </div>
                }
            </section>
        }
    }
}

#[component(css = AttentionPage)]
fn Row<'a>(t: Ops, item: &'a Item, head: &'a [&'static str; 6], index: usize) -> impl Render {
    // admin-web's `severityTone`: critical is danger, warning a warning, info neutral.
    let (label, tone, edge) = match item.severity {
        Severity::Critical => (t.attention_severity_critical(), BadgeTone::Destructive, Critical),
        Severity::Warning => (t.attention_severity_warning(), BadgeTone::Warning, Pressing),
        Severity::Info => (t.attention_severity_info(), BadgeTone::Neutral, Routine),
    };
    let due = item.due_at.as_deref().map_or_else(|| t.attention_not_set().to_owned(), |at| when(t, at));
    let open = open_href(&item.deep_link);
    let description = format!("attention-item-{index}");
    html! {
        <tr class={(Entry, edge)}>
            <td data-label={head[0]}><span class={toned(tone)}>{label}</span></td>
            <td data-label={head[1]} id={&description} class={Words}>{summary(t, item)}</td>
            <td data-label={head[2]}>{source(t, &item.source)}</td>
            <td data-label={head[3]}>{when(t, &item.observed_at)}</td>
            <td data-label={head[4]}>{due}</td>
            <td data-label={head[5]}>
                if let Some(href) = &open {
                    <a class={Open} aria-describedby={&description} href={href}>{t.attention_open()}</a>
                }
            </td>
        </tr>
    }
}
