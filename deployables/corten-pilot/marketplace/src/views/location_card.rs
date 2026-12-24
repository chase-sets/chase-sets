use corten::{form::Within, prelude::*, view::Id};
use platform::glyphs;
use platform::ui::{
    badge::{Badge, BadgeEmphasis, BadgeTone},
    button::{Button, ButtonSize, ButtonVariant},
    icon::Icon,
};

use super::{Draft, WriteForm};
use crate::{
    api::Location,
    app::url,
    auth::Viewer,
    form::LocationInput,
    recovery::Family,
    text::{Msg, Pilot},
};

/// The create form's id: a refused create's patch replaces it.
#[derive(Id, Clone, Copy)]
pub struct CreateFormId;

/// A location's save form.
#[derive(Id, Clone, Copy)]
pub struct LocationFormId<'a>(pub &'a str);

/// A location's archive form.
#[derive(Id)]
pub struct ArchiveFormId<'a>(pub &'a str);

/// How an input takes its text.
#[derive(Clone, Copy)]
pub enum Kind {
    Text,
    Email,
    Tel,
    Area,
}

/// A labelled input, its error next to it. The error is outside the label, so it is not part of
/// the input's name (it describes it).
#[component(css = LocationCard)]
pub fn Field<'a, I: Id>(
    label: &'a str,
    name: FieldName<String>,
    value: &'a str,
    kind: Kind,
    auto: &'a str,
    required: bool,
    hint: Option<&'a str>,
    errors: &'a Within<'a, I>,
) -> impl Render {
    let input = match kind {
        Kind::Email => "email",
        Kind::Tel => "tel",
        Kind::Text | Kind::Area => "text",
    };
    html! {
        <div class={Field}>
            <label class={Field}>
                <span class={Label}>{label}</span>
                if matches!(kind, Kind::Area) {
                    <textarea name={name} rows="2" required={required} {..errors.aria(name)}>{value}</textarea>
                } else {
                    <input type={input} name={name} value={value} autocomplete={auto} required={required} {..errors.aria(name)}>
                }
                if let Some(hint) = hint {
                    <span class={Hint}>{hint}</span>
                }
            </label>
            {errors.message(name)}
        </div>
    }
}

/// A location's fields: the create form and each location's save form. marketplace labels the
/// two from separate keys (`name` and `name.2`, ...), which hold the same text.
#[component(css = LocationCard)]
pub fn LocationFields<'a, I: Id + Copy>(t: Msg, p: Pilot, form_id: I, draft: &'a Draft, create: bool) -> impl Render {
    let f = LocationInput::FIELDS;
    let (i, e) = (&draft.input, draft.errors.within(form_id));
    let (name, description, code) = if create {
        (t.page_name(), t.page_description(), t.page_ship_from_code())
    } else {
        (t.page_name_2(), t.page_description_2(), t.page_ship_from_code_2())
    };
    // Where the stock is sent from: its label, field, value, input, autofill name and whether it is required.
    let address = [
        (t.page_ship_from_name(), f.ship_from_name, &i.ship_from_name, Kind::Text, "name", true),
        (t.page_ship_from_company(), f.ship_from_company, &i.ship_from_company, Kind::Text, "organization", false),
        (t.page_ship_from_line1(), f.ship_from_line1, &i.ship_from_line1, Kind::Text, "address-line1", true),
        (t.page_ship_from_line2(), f.ship_from_line2, &i.ship_from_line2, Kind::Text, "address-line2", false),
        (t.page_ship_from_city(), f.ship_from_city, &i.ship_from_city, Kind::Text, "address-level2", true),
        (t.page_ship_from_state(), f.ship_from_state, &i.ship_from_state, Kind::Text, "address-level1", true),
        (t.page_ship_from_postal_code(), f.ship_from_postal_code, &i.ship_from_postal_code, Kind::Text, "postal-code", true),
        (t.page_ship_from_country(), f.ship_from_country, &i.ship_from_country, Kind::Text, "country", true),
        (t.page_ship_from_phone(), f.ship_from_phone, &i.ship_from_phone, Kind::Tel, "tel", false),
        (t.page_ship_from_email(), f.ship_from_email, &i.ship_from_email, Kind::Email, "email", false),
    ];
    html! {
        <div class={Fields}>
            <Field label={name} name={f.name} value={&i.name} kind={Kind::Text} auto="off" required hint={None} errors={&e} />
            <Field
                label={code}
                name={f.ship_from_code}
                value={&i.ship_from_code}
                kind={Kind::Text}
                auto="off"
                required
                hint={Some(p.locations_code_hint())}
                errors={&e}
            />
            <Field
                label={description}
                name={f.description}
                value={&i.description}
                kind={Kind::Area}
                auto="off"
                required={false}
                hint={None}
                errors={&e}
            />
        </div>
        <fieldset class={Group}>
            <legend class={Legend}>{p.locations_ships_from()}</legend>
            <div class={Fields}>
                for (label, name, value, kind, auto, required) in address {
                    <Field
                        label={label}
                        name={name}
                        value={value}
                        kind={kind}
                        auto={auto}
                        required={required}
                        hint={None}
                        errors={&e}
                    />
                }
            </div>
        </fieldset>
    }
}

/// Create a location.
#[component(css = LocationCard)]
pub fn CreateForm<'a>(t: Msg, p: Pilot, viewer: &'a Viewer, draft: &'a Draft, enabled: bool) -> impl Patch {
    html! {
        <WriteForm
            t={t}
            id={CreateFormId}
            action={url::Locations::default()}
            viewer={viewer}
            family={Family::Create}
            target="draft"
            attempt={LocationInput::FIELDS.attempt}
            errors={&draft.errors}
            enabled={enabled}
        >
            <LocationFields t={t} p={p} form_id={CreateFormId} draft={draft} create />
            <p class={Buttons}>
                <button class={Button { variant: ButtonVariant::Primary, size: ButtonSize::Md }} type="submit">
                    {t.page_create_location_2()}
                </button>
            </p>
        </WriteForm>
    }
}

/// Save a location.
#[component(css = LocationCard)]
pub fn UpdateForm<'a>(t: Msg, p: Pilot, viewer: &'a Viewer, id: &'a str, draft: &'a Draft, enabled: bool) -> impl Patch {
    html! {
        <WriteForm
            t={t}
            id={LocationFormId(id)}
            action={url::Location { id }}
            viewer={viewer}
            family={Family::Update}
            target={id}
            attempt={LocationInput::FIELDS.attempt}
            errors={&draft.errors}
            enabled={enabled}
        >
            <LocationFields t={t} p={p} form_id={LocationFormId(id)} draft={draft} create={false} />
            <p class={Buttons}>
                <button class={Button { variant: ButtonVariant::Primary, size: ButtonSize::Md }} type="submit">
                    {t.page_save_location()}
                </button>
            </p>
        </WriteForm>
    }
}

/// Archive a location: its current fields go along as hidden inputs, as marketplace sends them.
#[component(css = LocationCard)]
pub fn ArchiveForm<'a>(t: Msg, p: Pilot, viewer: &'a Viewer, id: &'a str, draft: &'a Draft, enabled: bool) -> impl Patch {
    let f = LocationInput::FIELDS;
    let i = &draft.input;
    let hidden = [
        (f.name, &i.name),
        (f.description, &i.description),
        (f.ship_from_code, &i.ship_from_code),
        (f.ship_from_name, &i.ship_from_name),
        (f.ship_from_company, &i.ship_from_company),
        (f.ship_from_line1, &i.ship_from_line1),
        (f.ship_from_line2, &i.ship_from_line2),
        (f.ship_from_city, &i.ship_from_city),
        (f.ship_from_state, &i.ship_from_state),
        (f.ship_from_postal_code, &i.ship_from_postal_code),
        (f.ship_from_country, &i.ship_from_country),
        (f.ship_from_phone, &i.ship_from_phone),
        (f.ship_from_email, &i.ship_from_email),
    ];
    html! {
        <WriteForm
            t={t}
            id={ArchiveFormId(id)}
            action={url::Archive { id }}
            viewer={viewer}
            family={Family::Archive}
            target={id}
            attempt={LocationInput::FIELDS.attempt}
            errors={&draft.errors}
            enabled={enabled}
        >
            for (name, value) in &hidden {
                <input type="hidden" name={*name} value={value.as_str()}>
            }
            <p class={Buttons}>
                <button class={Button { variant: ButtonVariant::Secondary, size: ButtonSize::Md }} type="submit">
                    {t.page_archive_location()}
                </button>
                <span class={Hint}>{p.locations_archive_help()}</span>
            </p>
        </WriteForm>
    }
}

/// The locations under their title, one card each.
#[component(css = LocationCard)]
pub fn CardList<'a, C: Render>(title: &'a str, children: C) -> impl Render {
    html! {
        <section class={Locations} aria-labelledby="your-locations">
            <h2 id="your-locations" class={ListTitle}>{title}</h2>
            <ul class={List}>{children}</ul>
        </section>
    }
}

/// A form behind its title: open when it has something to say, or when there is nothing else to do.
/// Its form is in the page either way, so it works without a script.
#[component(css = LocationCard)]
pub fn Fold<'a, C: Render>(title: &'a str, open: bool, children: C) -> impl Render {
    html! {
        <details class={Fold} open={open}>
            <summary>
                <span>{title}</span>
                <Icon glyph={glyphs::CHEVRON_DOWN} />
            </summary>
            <div class={FoldBody}>{children}</div>
        </details>
    }
}

/// The address a location ships from, as it is written on a label.
fn lines(location: &Location) -> Vec<String> {
    let a = &location.ship_from_address;
    [
        Some(a.name.clone()),
        a.company.clone(),
        Some(a.line1.clone()),
        a.line2.clone(),
        (!a.city.trim().is_empty()).then(|| format!("{}, {} {}", a.city, a.state, a.postal_code)),
        Some(a.country.clone()),
    ]
    .into_iter()
    .flatten()
    .filter(|line| !line.trim().is_empty())
    .collect()
}

/// One location: its name, code and description, the address it ships from and, while it is in use,
/// its save and archive forms. Inventory refuses every change to an archived one, so it has none.
#[component(css)]
pub fn LocationCard<'a>(
    t: Msg,
    p: Pilot,
    viewer: &'a Viewer,
    location: &'a Location,
    update: &'a Draft,
    archive: &'a Draft,
    enabled: bool,
) -> impl Render {
    let id = location.storage_location_id.as_str();
    let refused = !update.errors.is_empty() || !archive.errors.is_empty();
    html! {
        <li class={Card} data-archived={location.is_archived.then_some("")}>
            <div class={Head}>
                <p class={Name}>{&location.name}</p>
                <span class={Badge { tone: BadgeTone::Neutral, emphasis: BadgeEmphasis::Soft }}>{&location.ship_from_code}</span>
                if location.is_archived {
                    <span class={Badge { tone: BadgeTone::Warning, emphasis: BadgeEmphasis::Soft }}>{t.page_archived()}</span>
                }
            </div>
            if let Some(description) = location.description.as_deref().filter(|d| !d.trim().is_empty()) {
                <p class={Muted}>{description}</p>
            }
            <div class={Address}>
                <p class={Label}>{p.locations_ships_from()}</p>
                let written = lines(location);
                if written.is_empty() {
                    <p class={Muted}>{p.locations_no_address()}</p>
                } else {
                    <address class={Lines}>
                        for line in written {
                            <span>{line}</span>
                        }
                    </address>
                }
            </div>
            if !location.is_archived {
                <Fold title={p.locations_edit()} open={refused}>
                    <UpdateForm t={t} p={p} viewer={viewer} id={id} draft={update} enabled={enabled} />
                    <ArchiveForm t={t} p={p} viewer={viewer} id={id} draft={archive} enabled={enabled} />
                </Fold>
            }
        </li>
    }
}
