//! The labelled inputs a form on an account's pages is made of, drawn by the kit's `Field`.
use corten::{form::Within, prelude::*, view::Id};
use platform::ui::{field::Field, input::Input, select::Select, textarea::Textarea};

/// What was wrong with a form as a whole, read first when the page comes back refused. A refused
/// field takes focus itself.
#[component(css = FormFields)]
pub fn FormRefusal<'a>(errors: &'a Errors) -> impl Render {
    html! {
        if errors.form().is_some() {
            <div class={Refusal} tabindex="-1" autofocus>{errors.form_message()}</div>
        }
    }
}

/// A form's fields and its buttons, off while it is `held`: its last change is not confirmed yet.
#[component(css = FormFields)]
pub fn FormBody<C: Render>(held: bool, children: C) -> impl Render {
    html! { <fieldset class={Controls} disabled={held}>{children}</fieldset> }
}

/// Fields side by side where there is room for two.
#[component(css)]
pub fn FormFields<C: Render>(children: C) -> impl Render {
    html! { <div class={Fields}>{children}</div> }
}

/// Fields that belong together, under their own title.
#[component(css = FormFields)]
pub fn FormGroup<'a, C: Render>(title: &'a str, children: C) -> impl Render {
    html! {
        <fieldset class={Group}>
            <legend class={Legend}>{title}</legend>
            <FormFields>{children}</FormFields>
        </fieldset>
    }
}

/// The fewest characters Auth takes for a new password (its `password-strength.ts`), which the
/// pages' words say too.
const PASSWORD_MIN_LENGTH: u32 = 12;

/// How an input takes its text.
#[derive(Clone, Copy)]
pub enum Kind {
    Text,
    Email,
    Tel,
    Area,
    /// Always drawn empty: what was typed never comes back with a refused form. A `refused` one takes
    /// the focus, with a script or without.
    Password {
        refused: bool,
    },
}

/// A labelled input with its hint and its error, drawn by the kit's `Field`. The browser holds a
/// `new-password` to Auth's shortest.
#[component(css = FormFields)]
pub fn FormField<'a, I: Id>(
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
        Kind::Password { .. } => "password",
        Kind::Text | Kind::Area => "text",
    };
    let value = if matches!(kind, Kind::Password { .. }) { "" } else { value };
    html! {
        <Field id={errors.id(name)} label={label} hint={hint.unwrap_or_default()} error={errors.message(name)}>
            if matches!(kind, Kind::Area) {
                <textarea class={Textarea {}} rows="2" required={required} {..errors.control(name).hint()}>{value}</textarea>
            } else {
                <input
                    class={Input {}}
                    type={input}
                    value={value}
                    autocomplete={auto}
                    required={required}
                    minlength={(auto == "new-password").then_some(PASSWORD_MIN_LENGTH)}
                    autofocus={matches!(kind, Kind::Password { refused: true })}
                    {..errors.control(name).hint()}
                >
            }
        </Field>
    }
}

/// A labelled choice, its options written inside.
#[component(css = FormFields)]
pub fn FormChoice<'a, I: Id, C: Render>(
    label: &'a str,
    name: FieldName<String>,
    auto: &'a str,
    errors: &'a Within<'a, I>,
    children: C,
) -> impl Render {
    html! {
        <Field id={errors.id(name)} label={label} hint="" error={errors.message(name)}>
            <select class={Select {}} autocomplete={auto} required {..errors.control(name).hint()}>{children}</select>
        </Field>
    }
}
