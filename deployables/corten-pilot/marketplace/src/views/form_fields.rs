//! The labelled inputs a form on an account's pages is made of, drawn by the kit's `Field`.
use corten::{form::Within, prelude::*, view::Id};
use platform::ui::{field::Field, input::Input, select::Select, textarea::Textarea};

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

/// How an input takes its text.
#[derive(Clone, Copy)]
pub enum Kind {
    Text,
    Email,
    Tel,
    Area,
}

/// A labelled input with its hint and its error, drawn by the kit's `Field`.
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
        Kind::Text | Kind::Area => "text",
    };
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
