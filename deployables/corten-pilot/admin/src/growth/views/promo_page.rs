//! Promo Bar (`PromoBarAdminPage`). Top to bottom: the header, what the last write did, the public
//! preview of the messages live now, Create message, and the messages with their status and
//! actions, which stack on a phone, a row a block of labelled lines. Edit opens a sheet and Delete
//! a confirmation, each an open `<dialog>` closed by a link back to the page; corten-ui's dialog
//! makes it modal with JavaScript. Every write is a plain post. The start and end times are drawn
//! in the operator's zone, named under each, and the form sends that zone back.
use corten::{form::DrawZone, prelude::*};
use jiff::Timestamp;
use platform::callout::Callout;
use platform::{
    buttons::{destructive, outline, primary},
    heading::{Eyebrow, HeadStack, LeadTitle, PageTitle, PartTitle},
    ui::{
        badge::BadgeTone,
        empty_state::EmptyState,
        table::{CellLabel, Table as KitTable, TableLayout},
    },
};

use crate::{
    growth::promo::{Message, MessageForm, PromoScreen, Status, TONES, url},
    text::Gro,
    views::{small, toned},
};

/// The open sheet's title, which names it.
#[derive(Id)]
pub struct PromoSheetTitleId;

/// A preview link as admin-web resolves it (`resolveAdminPreviewHref`): a marketplace path on the
/// marketplace's origin, and no link when that origin is unknown.
pub fn preview_href(href: Option<&str>, marketplace: Option<&str>) -> Option<String> {
    let href = href?;
    if !href.starts_with('/') {
        return Some(href.to_owned());
    }
    marketplace.map(|origin| format!("{}{href}", origin.trim_end_matches('/')))
}

fn status_words(t: Gro, status: Status) -> &'static str {
    match status {
        Status::Active => t.promo_status_active(),
        Status::Scheduled => t.promo_status_scheduled(),
        Status::Expired => t.promo_status_expired(),
        Status::Inactive => t.promo_status_inactive(),
    }
}

fn status_tone(status: Status) -> BadgeTone {
    match status {
        Status::Active => BadgeTone::Success,
        Status::Scheduled => BadgeTone::Info,
        Status::Expired => BadgeTone::Warning,
        Status::Inactive => BadgeTone::Neutral,
    }
}

fn tone_words(t: Gro, tone: &str) -> &'static str {
    match tone {
        "success" => t.promo_tone_success(),
        "warning" => t.promo_tone_warning(),
        _ => t.promo_tone_info(),
    }
}

fn done_words(t: Gro, done: &str) -> &'static str {
    match done {
        "created" => t.promo_action_created(),
        "updated" => t.promo_action_updated(),
        "activated" => t.promo_action_activated(),
        "deactivated" => t.promo_action_deactivated(),
        _ => t.promo_action_deleted(),
    }
}

/// A message's fields (`PromoBarMessageFields`): one column on a phone, two from 40rem, four from 80rem.
#[component(css = PromoPage)]
fn PromoFields<'a>(t: Gro, form: &'a MessageForm, zone: &'a DrawZone) -> impl Render {
    let f = MessageForm::FIELDS;
    html! {
        <div class={Fields}>
            {zone.field(f.zone)}
            <label class={Field}>
                <span>{t.promo_field_title()}</span>
                <input type="text" name={f.title} value={&form.title} required>
            </label>
            <label class={Field}>
                <span>{t.promo_field_href()}</span>
                <input type="text" name={f.href} value={&form.href} placeholder="/sales-fees">
            </label>
            <label class={Field}>
                <span>{t.promo_field_link_label()}</span>
                <input type="text" name={f.link_label} value={&form.link_label}>
            </label>
            <label class={Field}>
                <span>{t.promo_field_tone()}</span>
                <select name={f.tone}>
                    for tone in TONES {
                        <option value={tone} selected={form.tone == tone}>{tone_words(t, tone)}</option>
                    }
                </select>
            </label>
            <label class={Field}>
                <span>{t.promo_field_description()}</span>
                <textarea name={f.description} rows="3">{&form.description}</textarea>
            </label>
            <label class={Field}>
                <span>{t.promo_field_display_order()}</span>
                <input type="number" name={f.display_order} value={&form.display_order}>
            </label>
            <label class={Field}>
                <span>{t.promo_field_starts_at()}</span>
                <input type="datetime-local" name={f.starts_at} value={&form.starts_at}>
                <small class={Muted}>{zone.name()}</small>
            </label>
            <label class={Field}>
                <span>{t.promo_field_ends_at()}</span>
                <input type="datetime-local" name={f.ends_at} value={&form.ends_at}>
                <small class={Muted}>{zone.name()}</small>
            </label>
            <label class={Check}>
                <input type="checkbox" name={f.is_active} value="true" checked={form.is_active == "true"}>
                <span>{t.promo_field_active()}</span>
            </label>
        </div>
    }
}

/// A sheet or confirmation over the page, closed by a link back to it. It says itself why its write
/// was refused, and takes focus there: it covers what the page says.
#[component(css = PromoPage)]
fn PromoSheet<'a, C: Render>(
    t: Gro,
    title: &'a str,
    description: Option<&'a str>,
    error: Option<&'a str>,
    close: &'a str,
    confirm: bool,
    children: C,
) -> impl Render {
    let back = refs();
    let page = url::Promo::default().href();
    html! {
        <dialog
            class={if confirm { Confirm } else { Drawer }}
            open
            role={if confirm { "alertdialog" } else { "dialog" }}
            aria-labelledby={PromoSheetTitleId}
            on:connect={corten_ui::dialog::modalClosedBy(target, back, signal)}
        >
            <header class={Head}>
                <div>
                    <h2 id={PromoSheetTitleId} class={LeadTitle {}}>{title}</h2>
                    if let Some(description) = description {
                        <p class={Words}>{description}</p>
                    }
                </div>
                <a ref={back} class={Close} href={&page} aria-label={close}>"\u{d7}"</a>
            </header>
            if let Some(error) = error {
                <div class={Callout::DANGER} role="alert" tabindex="-1" autofocus>
                    <p class={Strong}>{t.promo_action_failed()}</p>
                    <p>{error}</p>
                </div>
            }
            {children}
        </dialog>
    }
}

/// A message's row actions (`PromoBarRowActions`).
#[component(css = PromoPage)]
fn RowActions<'a>(t: Gro, message: &'a Message) -> impl Render {
    let f = MessageForm::FIELDS;
    let open = |edit: bool| url::Promo {
        open: url::Open {
            edit: edit.then(|| message.id.clone()),
            delete: (!edit).then(|| message.id.clone()),
            ..url::Open::default()
        },
    };
    html! {
        <div class={Actions}>
            <form method="post">
                <input type="hidden" name={f.id} value={&message.id}>
                <button
                    type="submit"
                    class={small::outline()}
                    name={f.intent}
                    value={if message.is_active { "deactivate" } else { "activate" }}
                >
                    {if message.is_active { t.promo_deactivate_action() } else { t.promo_activate_action() }}
                </button>
            </form>
            <a class={small::outline()} href={open(true)}>{t.promo_edit_action()}</a>
            <a class={small::outline()} href={open(false)}>{t.promo_delete_action()}</a>
        </div>
    }
}

/// The public preview (`PromoBar`): the messages live now, each in its tone.
#[component(css = PromoPage)]
fn Preview<'a>(messages: Vec<&'a Message>, marketplace: Option<&'a str>) -> impl Render {
    html! {
        if !messages.is_empty() {
            <ul class={Bars}>
                for message in messages {
                    <li class={Bar} data-tone={TONES.iter().find(|t| **t == message.tone).copied().unwrap_or("info")}>
                        <div class={Words}>
                            <p class={Strong}>{&message.title}</p>
                            if let Some(description) = &message.description {
                                <p class={Muted}>{description}</p>
                            }
                        </div>
                        if let (Some(href), Some(label)) = (preview_href(message.href.as_deref(), marketplace), &message.link_label) {
                            <a class={small::outline()} href={href}>{label}</a>
                        }
                    </li>
                }
            </ul>
        }
    }
}

#[component(css)]
pub fn PromoPage<'a>(t: Gro, screen: &'a PromoScreen, marketplace: Option<&'a str>) -> impl Render {
    let f = MessageForm::FIELDS;
    let now: Timestamp = screen.now;
    let error = screen.error.as_deref();
    let sheet = screen.edit.is_some() || screen.delete.is_some();
    let live: Vec<&Message> = screen.messages.iter().filter(|m| m.status(now) == Status::Active).collect();
    html! {
        <div class={Page}>
            <header class={HeadStack {}}>
                <p class={Eyebrow {}}>{t.promo_admin_eyebrow()}</p>
                <h1 class={PageTitle {}}>{t.promo_admin_title()}</h1>
                <p class={Muted}>{t.promo_admin_description()}</p>
            </header>
            if let Some(error) = error.filter(|_| !sheet) {
                <div class={Callout::DANGER} role="alert">
                    <p class={Strong}>{t.promo_action_failed()}</p>
                    <p>{error}</p>
                </div>
            } else if let Some(done) = &screen.done {
                <p class={Callout::SUCCESS} role="status">{done_words(t, done)}</p>
            }
            <section class={Card} aria-labelledby="pb-preview">
                <div>
                    <h2 class={PartTitle {}} id="pb-preview">{t.promo_preview_title()}</h2>
                    <p class={Muted}>{t.promo_preview_description()}</p>
                </div>
                <Preview messages={live} marketplace={marketplace} />
            </section>
            <section class={Card} aria-labelledby="pb-create">
                <h2 class={PartTitle {}} id="pb-create">{t.promo_create_title()}</h2>
                <form class={Form} method="post">
                    <input type="hidden" name={f.intent} value="create">
                    <PromoFields t={t} form={&screen.create} zone={&screen.zone} />
                    <button type="submit" class={primary()}>{t.promo_create_action()}</button>
                </form>
            </section>
            <section class={Card} aria-labelledby="pb-messages">
                <h2 class={PartTitle {}} id="pb-messages">{t.promo_messages_title()}</h2>
                if screen.messages.is_empty() {
                    <EmptyState title={t.promo_empty_title()}>
                        <p>{t.promo_empty_description()}</p>
                    </EmptyState>
                } else {
                    <div class={crate::views::TableSheet::PLAIN}>
                        <KitTable layout={TableLayout::Stack}>
                            <table class={Table}>
                                <thead>
                                    <tr>
                                        <th scope="col">{t.promo_column_status()}</th>
                                        <th scope="col">{t.promo_column_message()}</th>
                                        <th scope="col">{t.promo_column_order()}</th>
                                        <th scope="col">{t.promo_column_actions()}</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    for message in &screen.messages {
                                        <tr>
                                            <td>
                                                <CellLabel>{t.promo_column_status()}</CellLabel>
                                                <span
                                                    class={toned(status_tone(message.status(now)))}
                                                    data-status={format!("{:?}", message.status(now)).to_lowercase()}
                                                >
                                                    {status_words(t, message.status(now))}
                                                </span>
                                            </td>
                                            <td class={Words}>
                                                <CellLabel>{t.promo_column_message()}</CellLabel>
                                                <p class={Strong}>{&message.title}</p>
                                                if let Some(description) = &message.description {
                                                    <p class={Muted}>{description}</p>
                                                }
                                            </td>
                                            <td>
                                                <CellLabel>{t.promo_column_order()}</CellLabel>
                                                {t.number(message.display_order).to_string()}
                                            </td>
                                            <td>
                                                <CellLabel>{t.promo_column_actions()}</CellLabel>
                                                <RowActions t={t} message={message} />
                                            </td>
                                        </tr>
                                    }
                                </tbody>
                            </table>
                        </KitTable>
                    </div>
                }
            </section>
            if let Some(form) = &screen.edit {
                <PromoSheet
                    t={t}
                    title={t.promo_edit_title()}
                    description={Some(form.title.as_str())}
                    error={error}
                    close={t.promo_cancel_action()}
                    confirm={false}
                >
                    <form class={Form} method="post">
                        <input type="hidden" name={f.intent} value="update">
                        <input type="hidden" name={f.id} value={&form.id}>
                        <PromoFields t={t} form={form} zone={&screen.zone} />
                        <button type="submit" class={primary()}>{t.promo_update_action()}</button>
                    </form>
                </PromoSheet>
            } else if let Some(message) = &screen.delete {
                <PromoSheet
                    t={t}
                    title={t.promo_delete_confirm_title()}
                    description={Some(t.promo_delete_confirm_description(&message.title).to_string().as_str())}
                    error={error}
                    close={t.promo_cancel_action()}
                    confirm={true}
                >
                    <form class={Actions} method="post">
                        <input type="hidden" name={f.intent} value="delete">
                        <input type="hidden" name={f.id} value={&message.id}>
                        <button type="submit" class={destructive()}>{t.promo_delete_action()}</button>
                        <a class={outline()} href={url::Promo::default()}>{t.promo_cancel_action()}</a>
                    </form>
                </PromoSheet>
            }
        </div>
    }
}
