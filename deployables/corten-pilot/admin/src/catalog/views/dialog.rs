use corten::{
    form::Within,
    prelude::*,
    view::{AttrValue, Id},
};
use corten_ui::{ComboBox, Picker, Toast, Toaster};
use platform::{
    buttons::primary,
    ui::alert::{Alert, AlertEmphasis, AlertVariant, FailedAlert},
};

use crate::{
    catalog::api::{AppliesIds, DimensionDetail, ReferenceRow, ReferenceType},
    catalog::form::{
        AttachInput, BlueprintInput, CategoryInput, ComponentInput, DimensionInput, DimensionRuleInput, DimensionRulesInput,
        FieldInput, FieldRuleInput, FieldRulesInput, OptionInput, OrderInput, RefRecordInput, RefTypeInput, ReorderInput,
        TemplateInput,
    },
    text::{
        Cat, Pilot,
        pilot::{CatalogAppliesAnd, CatalogAppliesIs, CatalogAppliesOr},
    },
    views::{Draft, small},
};

/// A dialog around a form, opened by its [`Trigger`] (`command="show-modal"`, no script). It is
/// drawn `open` when its form came back (refused without JavaScript, or a label row added or
/// removed), or when it is an answer (a bulk preview, a bulk job), so it is in front of the user
/// either way; `corten_ui::dialog::modal` makes a dialog drawn open modal when it joins the page.
/// A `data-patch` submit in it that gets no answer is said in the dialog (`corten_ui::dialog::failed`
/// showing the kit's `FailedAlert`, a destructive alert in a live region), as the toaster behind a
/// modal dialog is covered and inert.
/// Not `Dialog`: the kit's `platform::ui::dialog::Dialog` would share its style symbol
/// (todd-skelton/corten#570).
#[component(css)]
pub fn CatalogDialog<'a, I: Id + AttrValue + Copy, C: Render>(
    p: Pilot,
    id: I,
    title: &'a str,
    description: Option<&'a str>,
    open: bool,
    close: &'a str,
    children: C,
) -> impl Patch {
    let heading = super::id_with(&id, "-title");
    let said = refs();
    html! {
        <dialog
            class={Dialog}
            id={id}
            aria-labelledby={&heading}
            open={open}
            on:connect={corten_ui::dialog::modal(target, signal)}
            on:corten:error={corten_ui::dialog::failed(event, target, said)}
        >
            <header class={Head}>
                <h2 class={Title} id={&heading}>{title}</h2>
                <button type="button" class={small::outline()} command="close" commandfor={id}>{close}</button>
            </header>
            if let Some(description) = description {
                <p class={Description}>{description}</p>
            }
            <FailedAlert said={said} emphasis={AlertEmphasis::Soft}>
                <p>{p.catalog_not_sent()}</p>
            </FailedAlert>
            {children}
        </dialog>
    }
}

/// Why a form as a whole was refused. Without a script the page is drawn again from its top, and a
/// form far down it is out of sight, so the browser goes to the refusal; a patch leaves the focus alone.
#[component]
pub fn Refusal<'a>(errors: &'a Errors) -> impl Render {
    html! {
        if errors.form().is_some() {
            <div tabindex="-1" autofocus>{errors.form_message()}</div>
        }
    }
}

/// The button that opens a dialog.
#[component(css = CatalogDialog)]
pub fn Trigger<'a, I: Id + AttrValue + Copy>(dialog: I, label: &'a str, secondary: bool) -> impl Render {
    html! {
        if secondary {
            <button type="button" class={small::outline()} command="show-modal" commandfor={dialog}>{label}</button>
        } else {
            <button type="button" class={small::primary()} command="show-modal" commandfor={dialog}>{label}</button>
        }
    }
}

/// The button that opens a dialog the server draws with what it needs (a reference record's
/// form, with the records it may name): a `GET` of `action` carrying `fields`, answered with the
/// dialog, or without JavaScript the page with it open.
#[component(css = CatalogDialog)]
pub fn Opens<'a>(action: &'a str, fields: &'a [(FieldName, &'a str)], label: &'a str, secondary: bool) -> impl Render {
    html! {
        <form class={Opens} method="get" action={action} data-patch>
            for (name, value) in fields {
                <input type="hidden" name={*name} value={*value}>
            }
            if secondary {
                <button type="submit" class={small::outline()}>{label}</button>
            } else {
                <button type="submit" class={small::primary()}>{label}</button>
            }
        </form>
    }
}

/// A labelled text input, its error next to it. The error is outside the label, so it is not
/// part of the input's name (it describes it).
#[component(css = CatalogDialog)]
pub fn Input<'a, I: Id>(label: &'a str, name: FieldName<String>, value: &'a str, errors: &'a Within<'a, I>) -> impl Render {
    html! {
        <div class={Field}>
            <label class={Field}>
                <span class={Label}>{label}</span>
                <input type="text" name={name} value={value} {..errors.aria(name)}>
            </label>
            {errors.message(name)}
        </div>
    }
}

/// A labelled text area (three rows), its error next to it.
#[component(css = CatalogDialog)]
pub fn TextArea<'a, I: Id>(label: &'a str, name: FieldName<String>, value: &'a str, errors: &'a Within<'a, I>) -> impl Render {
    html! {
        <div class={Field}>
            <label class={Field}>
                <span class={Label}>{label}</span>
                <textarea name={name} rows="3" {..errors.aria(name)}>{value}</textarea>
            </label>
            {errors.message(name)}
        </div>
    }
}
/// A labelled select.
#[component(css = CatalogDialog)]
pub fn Choice<'a, I: Id>(
    label: &'a str,
    name: FieldName<String>,
    options: &'a [(&'a str, &'a str)],
    value: &'a str,
    errors: &'a Within<'a, I>,
) -> impl Render {
    html! {
        <div class={Field}>
            <label class={Field}>
                <span class={Label}>{label}</span>
                <select name={name} {..errors.aria(name)}>
                    for (option, text) in options {
                        <option value={*option} selected={*option == value}>{*text}</option>
                    }
                </select>
            </label>
            {errors.message(name)}
        </div>
    }
}

/// The records a form offers by name: each one's id, and what it is listed as.
pub type Records = Vec<(String, String)>;

/// A labelled choice of one of `records` (`choose` is its empty choice), or with none to offer the
/// record's id, typed (`typed` is that input's label). A value that is not among them (a record
/// that was archived since) stays the choice, by its id: the form does not change it unasked.
#[component(css = CatalogDialog)]
pub fn RecordPick<'a, I: Id, T>(
    label: &'a str,
    typed: &'a str,
    choose: &'a str,
    name: FieldName<T>,
    records: &'a [(String, String)],
    value: &'a str,
    errors: &'a Within<'a, I>,
) -> impl Render {
    let picked = value.trim();
    let other = !picked.is_empty() && !records.iter().any(|(id, _)| id == picked);
    html! {
        <div class={Field}>
            <label class={Field}>
                <span class={Label}>{if records.is_empty() { typed } else { label }}</span>
                if records.is_empty() {
                    <input type="text" name={name} value={value} {..errors.aria(name)}>
                } else {
                    <select name={name} {..errors.aria(name)}>
                        <option value="">{choose}</option>
                        if other {
                            <option value={picked} selected>{picked}</option>
                        }
                        for (id, text) in records {
                            <option value={id} selected={id == picked}>{text}</option>
                        }
                    </select>
                }
            </label>
            {errors.message(name)}
        </div>
    }
}

/// A labelled checkbox.
#[component(css = CatalogDialog)]
pub fn Check<'a, T>(label: &'a str, name: FieldName<T>, checked: bool) -> impl Render {
    html! {
        <label class={Check}>
            <input type="checkbox" name={name} checked={checked}>
            {label}
        </label>
    }
}

/// The value kinds a dimension takes, as the dimension pages list them.
pub fn value_kinds(t: Cat) -> [(&'static str, &'static str); 3] {
    [("unordered", t.dimension_unordered()), ("ordered", t.dimension_ordered()), ("numeric", t.dimension_numeric())]
}

/// How a dimension's options match, as the dimension pages list them.
pub fn option_matchings(t: Cat) -> [(&'static str, &'static str); 2] {
    [("exact", t.dimension_exact()), ("or-better", t.dimension_or_better())]
}

/// A dimension's Option Matching in words (Exact unless it is or better, as admin-web says it).
pub fn option_matching(t: Cat, matching: &str) -> &'static str {
    if matching == "or-better" { t.dimension_or_better() } else { t.dimension_exact() }
}

/// The value types a field takes.
pub fn value_types(t: Cat) -> [(&'static str, &'static str); 7] {
    [
        ("string", t.field_string()),
        ("number", t.field_number()),
        ("boolean", t.field_boolean()),
        ("date", t.field_date()),
        ("json", t.field_json()),
        ("localized_text", t.field_localized_text()),
        ("reference", t.field_reference()),
    ]
}

/// A dimension's create form (with the id it was drawn with) or its edit form. Or better is
/// offered only for an ordered or numeric value kind: the script disables it and chooses Exact
/// when Unordered is chosen, as admin-web's dialogs do, and without it the form sends Exact for an
/// unordered dimension ([`DimensionInput::option_matching`]).
#[component(css = CatalogDialog, js)]
pub fn DimensionForm<'a, I: Id + AttrValue + Copy>(
    t: Cat,
    id: I,
    action: &'a str,
    create: bool,
    form: &'a Draft<DimensionInput>,
) -> impl Patch {
    let f = DimensionInput::FIELDS;
    let (i, e) = (&form.input, form.errors.within(id));
    let (kinds, matchings) = (value_kinds(t), option_matchings(t));
    html! {
        <form
            class={Form}
            id={id}
            method="post"
            action={action}
            data-patch
            on:connect={js::matching(f.value_kind, f.option_matching)}
            on:change={js::matching(f.value_kind, f.option_matching)}
        >
            {form.errors.form_message()}
            if create {
                <input type="hidden" name={f.dimension_id} value={&i.dimension_id}>
            }
            <Input label={t.dimension_key()} name={f.key} value={&i.key} errors={&e} />
            <Input label={t.dimension_name()} name={f.name} value={&i.name} errors={&e} />
            <Input label={t.dimension_description()} name={f.description} value={&i.description} errors={&e} />
            <Choice label={t.dimension_value_kind()} name={f.value_kind} options={&kinds} value={&i.value_kind} errors={&e} />
            <Choice
                label={t.dimension_option_matching()}
                name={f.option_matching}
                options={&matchings}
                value={&i.option_matching}
                errors={&e}
            />
            <p class={Hint}>{t.dimension_option_matching_description()}</p>
            <div class={Footer}>
                <button type="submit" class={primary()}>
                    {if create { t.dimension_list_create() } else { t.dimension_save_3() }}
                </button>
            </div>
        </form>
    }
}

/// A field's create form or its configure form.
#[component(css = CatalogDialog)]
pub fn FieldForm<'a, I: Id + AttrValue + Copy>(
    t: Cat,
    id: I,
    action: &'a str,
    create: bool,
    form: &'a Draft<FieldInput>,
) -> impl Patch {
    let f = FieldInput::FIELDS;
    let (i, e) = (&form.input, form.errors.within(id));
    let types = value_types(t);
    html! {
        <form class={Form} id={id} method="post" action={action} data-patch>
            {form.errors.form_message()}
            if create {
                <input type="hidden" name={f.field_id} value={&i.field_id}>
            }
            <Input label={t.field_key()} name={f.key} value={&i.key} errors={&e} />
            <Input label={t.field_name()} name={f.name} value={&i.name} errors={&e} />
            <Input label={t.field_description()} name={f.description} value={&i.description} errors={&e} />
            <Choice label={t.field_value_type()} name={f.value_type} options={&types} value={&i.value_type} errors={&e} />
            <div class={Checks}>
                <Check label={t.field_filterable()} name={f.filterable} checked={i.filterable} />
                <Check label={t.field_searchable()} name={f.searchable} checked={i.searchable} />
                <Check label={t.field_sortable()} name={f.sortable} checked={i.sortable} />
            </div>
            <div class={Footer}>
                <button type="submit" class={primary()}>{if create { t.field_list_create() } else { t.field_save() }}</button>
            </div>
        </form>
    }
}

/// A category's create form or its edit form (`CategoryListPage`'s and `CategoryDetailPage`'s
/// dialogs): the parent is an id, optional on create.
#[component(css = CatalogDialog)]
pub fn CategoryForm<'a, I: Id + AttrValue + Copy>(
    t: Cat,
    id: I,
    action: &'a str,
    create: bool,
    form: &'a Draft<CategoryInput>,
) -> impl Patch {
    let f = CategoryInput::FIELDS;
    let (i, e) = (&form.input, form.errors.within(id));
    let (parent, save) = if create {
        (t.category_list_parent_category_id_optional(), t.category_list_create())
    } else {
        (t.category_parent_category_id(), t.category_save())
    };
    html! {
        <form class={Form} id={id} method="post" action={action} data-patch>
            {form.errors.form_message()}
            if create {
                <input type="hidden" name={f.category_id} value={&i.category_id}>
            }
            <Input label={t.category_key()} name={f.key} value={&i.key} errors={&e} />
            <Input label={t.category_name()} name={f.name} value={&i.name} errors={&e} />
            <Input label={t.category_description()} name={f.description} value={&i.description} errors={&e} />
            <Input label={parent} name={f.parent_category_id} value={&i.parent_category_id} errors={&e} />
            <Input label={t.category_display_order()} name={f.display_order} value={&i.display_order} errors={&e} />
            <div class={Footer}>
                <button type="submit" class={primary()}>{save}</button>
            </div>
        </form>
    }
}

/// A component's create form or its edit form (`ComponentListPage`'s and `ComponentDetailPage`'s
/// dialogs): its key, name and description.
#[component(css = CatalogDialog)]
pub fn ComponentForm<'a, I: Id + AttrValue + Copy>(
    t: Cat,
    id: I,
    action: &'a str,
    create: bool,
    form: &'a Draft<ComponentInput>,
) -> impl Patch {
    let f = ComponentInput::FIELDS;
    let (i, e) = (&form.input, form.errors.within(id));
    html! {
        <form class={Form} id={id} method="post" action={action} data-patch>
            {form.errors.form_message()}
            if create {
                <input type="hidden" name={f.component_id} value={&i.component_id}>
            }
            <Input label={t.component_key()} name={f.key} value={&i.key} errors={&e} />
            <Input label={t.component_name()} name={f.name} value={&i.name} errors={&e} />
            <Input label={t.component_description()} name={f.description} value={&i.description} errors={&e} />
            <div class={Footer}>
                <button type="submit" class={primary()}>
                    {if create { t.component_list_create() } else { t.component_save() }}
                </button>
            </div>
        </form>
    }
}

/// A component's Add Field Rule form: the field, and Required.
#[component(css = CatalogDialog)]
pub fn FieldRuleForm<'a, I: Id + AttrValue + Copy>(
    t: Cat,
    p: Pilot,
    id: I,
    action: &'a str,
    form: &'a Draft<FieldRuleInput>,
    fields: &'a [(String, String)],
) -> impl Patch {
    let f = FieldRuleInput::FIELDS;
    let (i, e) = (&form.input, form.errors.within(id));
    html! {
        <form class={Form} id={id} method="post" action={action} data-patch>
            {form.errors.form_message()}
            <RecordPick
                label={t.component_field()}
                typed={t.component_field_id()}
                choose={p.catalog_choose_field()}
                name={f.field_id}
                records={fields}
                value={&i.field_id}
                errors={&e}
            />
            <div class={Checks}>
                <Check label={t.component_required_3()} name={f.required} checked={i.required} />
            </div>
            <div class={Footer}>
                <button type="submit" class={primary()}>{t.component_add()}</button>
            </div>
        </form>
    }
}

/// A component's Add Dimension Rule form: the dimension, Required, and the option ids it allows and
/// when it applies, typed as in admin-web.
#[component(css = CatalogDialog)]
pub fn DimensionRuleForm<'a, I: Id + AttrValue + Copy>(
    t: Cat,
    p: Pilot,
    id: I,
    action: &'a str,
    form: &'a Draft<DimensionRuleInput>,
    dimensions: &'a [(String, String)],
) -> impl Patch {
    let f = DimensionRuleInput::FIELDS;
    let (i, e) = (&form.input, form.errors.within(id));
    html! {
        <form class={Form} id={id} method="post" action={action} data-patch>
            {form.errors.form_message()}
            <RecordPick
                label={t.component_dimension()}
                typed={t.component_dimension_id()}
                choose={p.catalog_choose_dimension()}
                name={f.dimension_id}
                records={dimensions}
                value={&i.dimension_id}
                errors={&e}
            />
            <div class={Checks}>
                <Check label={t.component_required_4()} name={f.required} checked={i.required} />
            </div>
            <Input
                label={t.component_allowed_option_ids_comma_separated_leave()}
                name={f.allowed_option_ids}
                value={&i.allowed_option_ids}
                errors={&e}
            />
            <Input
                label={t.component_applies_when_dimensionid_optionid_optionid_comma()}
                name={f.applies_when}
                value={&i.applies_when}
                errors={&e}
            />
            <div class={Footer}>
                <button type="submit" class={primary()}>{t.component_add_2()}</button>
            </div>
        </form>
    }
}
/// A reference type's create form or its edit form; its attribute keys one per line.
#[component(css = CatalogDialog)]
pub fn RefTypeForm<'a, I: Id + AttrValue + Copy>(
    t: Cat,
    id: I,
    action: &'a str,
    create: bool,
    form: &'a Draft<RefTypeInput>,
) -> impl Patch {
    let f = RefTypeInput::FIELDS;
    let (i, e) = (&form.input, form.errors.within(id));
    html! {
        <form class={Form} id={id} method="post" action={action} data-patch>
            {form.errors.form_message()}
            if create {
                <input type="hidden" name={f.reference_type_id} value={&i.reference_type_id}>
            }
            <Input label={t.ref_type_key()} name={f.key} value={&i.key} errors={&e} />
            <Input label={t.ref_type_name()} name={f.name} value={&i.name} errors={&e} />
            <Input label={t.ref_type_description()} name={f.description} value={&i.description} errors={&e} />
            <TextArea label={t.ref_type_attribute_keys()} name={f.attribute_keys} value={&i.attribute_keys} errors={&e} />
            <p class={Hint}>{t.ref_type_attribute_keys_description()}</p>
            <div class={Footer}>
                <button type="submit" class={primary()}>
                    {if create { t.ref_type_list_create() } else { t.ref_type_save() }}
                </button>
            </div>
        </form>
    }
}

/// A relationship row's record picker (corten-ui's `ComboBox`), by its form's id and row.
#[derive(Id)]
struct ReferenceRowId<'a>(&'a str);

/// A reference record's create form or its edit form. The type is picked from the active types
/// (typed when there are none); a relationship's record is picked from `records` with
/// corten-ui's combobox (a select without JavaScript), the record itself left out (`own`).
#[component(css = CatalogDialog)]
pub fn RefRecordForm<'a, I: Id + AttrValue + Copy>(
    t: Cat,
    id: I,
    action: &'a str,
    create: bool,
    form: &'a Draft<RefRecordInput>,
    types: &'a [ReferenceType],
    records: &'a [ReferenceRow],
    own: &'a str,
) -> impl Patch {
    let f = RefRecordInput::FIELDS;
    let (i, e) = (&form.input, form.errors.within(id));
    let mut type_labels: Vec<(String, String)> = types
        .iter()
        .map(|ty| {
            (
                ty.key.clone(),
                t.ref_record_reference_type_option(crate::text::cat::RefRecordReferenceTypeOption {
                    name: &ty.name,
                    key: &ty.key,
                })
                .to_string(),
            )
        })
        .collect();
    // A record whose type is no longer active keeps it: the select does not change it unasked.
    if !i.type_key.is_empty() && !type_labels.iter().any(|(key, _)| *key == i.type_key) {
        type_labels.insert(0, (i.type_key.clone(), i.type_key.clone()));
    }
    let mut record_labels: Vec<(String, String)> = records
        .iter()
        .filter(|r| r.reference_record_id != own)
        .map(|r| {
            (
                r.reference_record_id.clone(),
                t.ref_record_reference_record_option(crate::text::cat::RefRecordReferenceRecordOption {
                    name: &r.name,
                    type_key: &r.type_key,
                    key: &r.key,
                })
                .to_string(),
            )
        })
        .collect();
    let rows = i.rows();
    // A row's record that is not among the choices (past the 500 read, or not read yet) is still
    // an option, by its id: the select would otherwise fall back to none and drop it on save.
    for (_, picked) in &rows {
        let picked = picked.trim();
        if !picked.is_empty() && !record_labels.iter().any(|(value, _)| value == picked) {
            record_labels.push((picked.to_owned(), picked.to_owned()));
        }
    }
    let row_ids: Vec<String> = (0..rows.len()).map(|row| super::id_with(&id, &format!("-{row}"))).collect();
    let (choose, none) = (t.ref_record_choose_reference_record(), t.ref_record_no_reference_records_match());
    html! {
        let type_options: Vec<(&str, &str)> = type_labels.iter().map(|(k, l)| (k.as_str(), l.as_str())).collect();
        let choices: Vec<corten_ui::Choice<&str>> =
            record_labels.iter().map(|(value, label)| corten_ui::Choice::new(value.as_str(), label.as_str())).collect();
        let pickers: Vec<Picker<ReferenceRowId, &str>> = rows
            .iter()
            .zip(&row_ids)
            .map(|((_, value), row_id)| Picker {
                value: Some(value.trim()).filter(|v| !v.is_empty()),
                ..Picker::new(ReferenceRowId(row_id), f.reference_id, choose, none, &choices)
            })
            .collect();
        <form class={Form} id={id} method="post" action={action} data-patch>
            <button type="submit" class={Default} tabindex="-1" aria-hidden="true">
                {if create { t.ref_record_list_create() } else { t.ref_record_save() }}
            </button>
            {form.errors.form_message()}
            if create {
                <input type="hidden" name={f.reference_record_id} value={&i.reference_record_id}>
            }
            if type_options.is_empty() {
                <Input label={t.ref_record_type_key()} name={f.type_key} value={&i.type_key} errors={&e} />
            } else {
                <Choice
                    label={t.ref_record_reference_type()}
                    name={f.type_key}
                    options={&type_options}
                    value={&i.type_key}
                    errors={&e}
                />
            }
            <Input label={t.ref_record_key()} name={f.key} value={&i.key} errors={&e} />
            <Input label={t.ref_record_name()} name={f.name} value={&i.name} errors={&e} />
            <Input label={t.ref_record_description()} name={f.description} value={&i.description} errors={&e} />
            <TextArea label={t.ref_record_attributes()} name={f.attributes} value={&i.attributes} errors={&e} />
            <p class={Hint}>{t.ref_record_attributes_description()}</p>
            <fieldset class={Labels}>
                <legend>{t.ref_record_relationships()}</legend>
                for (row, ((kind, _), (picker, row_id))) in rows.iter().zip(pickers.iter().zip(&row_ids)).enumerate() {
                    <div class={(Row, RuleRow)}>
                        <label class={Field}>
                            <span class={Label}>{t.ref_record_relationship()}</span>
                            <input type="text" name={f.relationship_type} value={*kind}>
                        </label>
                        <div class={Field}>
                            <label class={Label} for={ReferenceRowId(row_id)}>{t.ref_record_reference_record()}</label>
                            <ComboBox field={picker} />
                        </div>
                        <button type="submit" class={small::outline()} name={f.rerow} value={row} formnovalidate>
                            {t.ref_record_remove()}
                        </button>
                    </div>
                }
                {e.message(f.relationship_type)}
                <div>
                    <button type="submit" class={small::outline()} name={f.rerow} value="add" formnovalidate>
                        {t.ref_record_add_relationship()}
                    </button>
                </div>
            </fieldset>
            <div class={Footer}>
                <button type="submit" class={primary()}>
                    {if create { t.ref_record_list_create() } else { t.ref_record_save() }}
                </button>
            </div>
        </form>
    }
}
/// What a display template targets (`targetKindOptions`).
pub fn target_kinds(t: Cat) -> [(&'static str, &'static str); 5] {
    [
        ("global", t.target_global()),
        ("blueprint", t.target_blueprint()),
        ("category", t.target_category()),
        ("reference-record", t.target_reference_record()),
        ("catalog-item", t.target_catalog_item()),
    ]
}

/// A display template's target as admin-web shows it (`formatTarget`): the kind, and the id
/// unless it is global.
pub fn format_target(t: Cat, kind: &str, id: Option<&str>) -> String {
    let label = target_kinds(t).into_iter().find(|(k, _)| *k == kind).map_or(kind, |(_, label)| label);
    if kind == "global" { label.to_owned() } else { format!("{label}: {}", id.unwrap_or("\u{2014}")) }
}

/// A display template's create form or its edit form. admin-web hides Target ID for a global
/// target; here the stylesheet does (`:has`), so it needs no script: a global target's id is
/// not sent either way.
#[component(css = CatalogDialog)]
pub fn TemplateForm<'a, I: Id + AttrValue + Copy>(
    t: Cat,
    id: I,
    action: &'a str,
    create: bool,
    form: &'a Draft<TemplateInput>,
) -> impl Patch {
    let f = TemplateInput::FIELDS;
    let (i, e) = (&form.input, form.errors.within(id));
    let kinds = target_kinds(t);
    html! {
        <form class={(Form, Template)} id={id} method="post" action={action} data-patch>
            {form.errors.form_message()}
            if create {
                <input type="hidden" name={f.display_template_id} value={&i.display_template_id}>
            }
            <Input label={t.template_key()} name={f.key} value={&i.key} errors={&e} />
            <Input label={t.template_name()} name={f.name} value={&i.name} errors={&e} />
            <Input label={t.template_description()} name={f.description} value={&i.description} errors={&e} />
            <Choice label={t.template_target_kind()} name={f.target_kind} options={&kinds} value={&i.target_kind} errors={&e} />
            <div class={TargetId}>
                <Input label={t.template_target_id()} name={f.target_id} value={&i.target_id} errors={&e} />
            </div>
            <Input label={t.template_priority()} name={f.priority} value={&i.priority} errors={&e} />
            <TextArea label={t.template_title_template()} name={f.title_template} value={&i.title_template} errors={&e} />
            <TextArea
                label={t.template_subtitle_template()}
                name={f.subtitle_template}
                value={&i.subtitle_template}
                errors={&e}
            />
            <div class={Footer}>
                <button type="submit" class={primary()}>
                    {if create { t.template_list_create() } else { t.template_save() }}
                </button>
            </div>
        </form>
    }
}
/// A blueprint's create form or its edit form.
#[component(css = CatalogDialog)]
pub fn BlueprintForm<'a, I: Id + AttrValue + Copy>(
    t: Cat,
    id: I,
    action: &'a str,
    create: bool,
    form: &'a Draft<BlueprintInput>,
) -> impl Patch {
    let f = BlueprintInput::FIELDS;
    let (i, e) = (&form.input, form.errors.within(id));
    html! {
        <form class={Form} id={id} method="post" action={action} data-patch>
            {form.errors.form_message()}
            if create {
                <input type="hidden" name={f.blueprint_id} value={&i.blueprint_id}>
            }
            <Input label={t.blueprint_key()} name={f.key} value={&i.key} errors={&e} />
            <Input label={t.blueprint_name()} name={f.name} value={&i.name} errors={&e} />
            <Input label={t.blueprint_description()} name={f.description} value={&i.description} errors={&e} />
            <div class={Footer}>
                <button type="submit" class={primary()}>
                    {if create { t.blueprint_list_create() } else { t.blueprint_save() }}
                </button>
            </div>
        </form>
    }
}

/// A blueprint's Attach Component form: the component.
#[component(css = CatalogDialog)]
pub fn AttachForm<'a, I: Id + AttrValue + Copy>(
    t: Cat,
    p: Pilot,
    id: I,
    action: &'a str,
    form: &'a Draft<AttachInput>,
    components: &'a [(String, String)],
) -> impl Patch {
    let f = AttachInput::FIELDS;
    let (i, e) = (&form.input, form.errors.within(id));
    html! {
        <form class={Form} id={id} method="post" action={action} data-patch>
            {form.errors.form_message()}
            <RecordPick
                label={t.blueprint_component()}
                typed={t.blueprint_component_id()}
                choose={p.catalog_choose_component()}
                name={f.component_id}
                records={components}
                value={&i.component_id}
                errors={&e}
            />
            <div class={Footer}>
                <button type="submit" class={primary()}>{t.blueprint_attach()}</button>
            </div>
        </form>
    }
}

/// A blueprint's Set Product Resolution Rules form: the canonical dimension order as ids.
#[component(css = CatalogDialog)]
pub fn OrderForm<'a, I: Id + AttrValue + Copy>(t: Cat, id: I, action: &'a str, form: &'a Draft<OrderInput>) -> impl Patch {
    let f = OrderInput::FIELDS;
    let (i, e) = (&form.input, form.errors.within(id));
    html! {
        <form class={Form} id={id} method="post" action={action} data-patch>
            {form.errors.form_message()}
            <Input
                label={t.blueprint_canonical_dimension_order()}
                name={f.canonical_dimension_order}
                value={&i.canonical_dimension_order}
                errors={&e}
            />
            <div class={Footer}>
                <button type="submit" class={primary()}>{t.blueprint_save_2()}</button>
            </div>
        </form>
    }
}

/// A blueprint's Set Field Rules form: a row per rule. Add Rule and Remove post the form back to
/// be drawn with a row more or less (nothing written); the hidden first button is the form's
/// default, so Enter saves.
#[component(css = CatalogDialog)]
pub fn FieldRulesForm<'a, I: Id + AttrValue + Copy>(
    t: Cat,
    p: Pilot,
    id: I,
    action: &'a str,
    form: &'a Draft<FieldRulesInput>,
    fields: &'a [(String, String)],
) -> impl Patch {
    let f = FieldRulesInput::FIELDS;
    let (rows, e) = (form.input.rows(), form.errors.within(id));
    html! {
        <form class={Form} id={id} method="post" action={action} data-patch>
            <button type="submit" class={Default} tabindex="-1" aria-hidden="true">{t.blueprint_save_3()}</button>
            {form.errors.form_message()}
            for (row, (field, required)) in rows.iter().enumerate() {
                <div class={(Row, RuleRow)}>
                    <RecordPick
                        label={t.blueprint_field()}
                        typed={t.blueprint_field_id()}
                        choose={p.catalog_choose_field()}
                        name={f.field_id}
                        records={fields}
                        value={field}
                        errors={&e}
                    />
                    <label class={Check}>
                        <input type="checkbox" name={f.required} value={row} checked={*required}>
                        {t.blueprint_required_3()}
                    </label>
                    <button type="submit" class={small::outline()} name={f.rerow} value={row} formnovalidate>
                        {t.blueprint_remove()}
                    </button>
                </div>
            }
            <div>
                <button type="submit" class={small::outline()} name={f.rerow} value="add" formnovalidate>
                    {t.blueprint_add_rule()}
                </button>
            </div>
            <div class={Footer}>
                <button type="submit" class={primary()}>{t.blueprint_save_3()}</button>
            </div>
        </form>
    }
}

/// A blueprint's Set Dimension Rules form: a row per rule, as [`FieldRulesForm`].
#[component(css = CatalogDialog)]
pub fn DimensionRulesForm<'a, I: Id + AttrValue + Copy>(
    t: Cat,
    p: Pilot,
    id: I,
    action: &'a str,
    form: &'a Draft<DimensionRulesInput>,
    dimensions: &'a [(String, String)],
) -> impl Patch {
    let f = DimensionRulesInput::FIELDS;
    let (rows, e) = (form.input.rows(), form.errors.within(id));
    html! {
        <form class={Form} id={id} method="post" action={action} data-patch>
            <button type="submit" class={Default} tabindex="-1" aria-hidden="true">{t.blueprint_save_4()}</button>
            {form.errors.form_message()}
            for (row, rule) in rows.iter().enumerate() {
                <fieldset class={Labels}>
                    <div class={(Row, RuleRow)}>
                        <RecordPick
                            label={t.blueprint_dimension()}
                            typed={t.blueprint_dimension_id()}
                            choose={p.catalog_choose_dimension()}
                            name={f.dimension_id}
                            records={dimensions}
                            value={&rule.dimension_id}
                            errors={&e}
                        />
                        <label class={Check}>
                            <input type="checkbox" name={f.required} value={row} checked={rule.required}>
                            {t.blueprint_required_4()}
                        </label>
                        <button type="submit" class={small::outline()} name={f.rerow} value={row} formnovalidate>
                            {t.blueprint_remove_2()}
                        </button>
                    </div>
                    <label class={Field}>
                        <span class={Label}>{t.blueprint_allowed_option_ids_comma_separated_leave()}</span>
                        <input type="text" name={f.allowed_option_ids} value={&rule.allowed_option_ids}>
                    </label>
                    <label class={Field}>
                        <span class={Label}>{t.blueprint_applies_when_dimensionid_optionid_optionid_comma()}</span>
                        <input type="text" name={f.applies_when} value={&rule.applies_when}>
                    </label>
                </fieldset>
            }
            <div>
                <button type="submit" class={small::outline()} name={f.rerow} value="add" formnovalidate>
                    {t.blueprint_add_rule_2()}
                </button>
            </div>
            <div class={Footer}>
                <button type="submit" class={primary()}>{t.blueprint_save_4()}</button>
            </div>
        </form>
    }
}
/// What the rules of a dimension's options name.
#[derive(Default)]
pub struct RuleNames {
    /// The dimensions an option may depend on.
    pub choices: Records,
    /// Those that one does depend on, with their options.
    pub named: Vec<DimensionDetail>,
}

impl RuleNames {
    /// A dimension's name, or the id of one that could not be read.
    fn dimension<'a>(&'a self, id: &'a str) -> &'a str {
        self.find(id).map_or(id, |detail| &detail.dimension.name)
    }

    fn find(&self, id: &str) -> Option<&DimensionDetail> {
        self.named.iter().find(|detail| detail.dimension.dimension_id == id)
    }

    /// The options a clause may name, each with whether it does: the dimension's active ones, and any
    /// other that the clause names already.
    fn options<'a>(&'a self, clause: &'a AppliesIds) -> Vec<(&'a str, &'a str, bool)> {
        let options = self.find(&clause.dimension_id).map_or(&[][..], |detail| &detail.options);
        let is_named = |id: &str| clause.option_ids.iter().any(|named| named == id);
        let known = options.iter().filter(|option| option.status == "active" || is_named(&option.option_id));
        let known = known.map(|option| {
            let label = if option.label.is_empty() { &option.code } else { &option.label };
            (option.option_id.as_str(), label.as_str(), is_named(&option.option_id))
        });
        let unknown = clause.option_ids.iter().filter(|id| !options.iter().any(|option| option.option_id == **id));
        known.chain(unknown.map(|id| (id.as_str(), id.as_str(), true))).collect()
    }
}

/// When an option applies, in words.
pub fn applies(p: Pilot, names: &RuleNames, rule: &[AppliesIds]) -> String {
    fn listed(items: Vec<String>, both: impl Fn(&str, &str) -> String) -> String {
        match items.split_last() {
            Some((last, first)) if !first.is_empty() => both(&first.join(", "), last),
            _ => items.concat(),
        }
    }
    if rule.is_empty() {
        return p.catalog_applies_always().to_owned();
    }
    let clauses = rule.iter().map(|clause| {
        let options = names.options(clause).into_iter().filter(|(_, _, named)| *named);
        let options = options.map(|(_, label, _)| label.to_owned()).collect();
        let options = listed(options, |first, last| p.catalog_applies_or(CatalogAppliesOr { first, last }).to_string());
        let dimension = names.dimension(&clause.dimension_id);
        p.catalog_applies_is(CatalogAppliesIs { dimension, options: &options }).to_string()
    });
    let clauses = listed(clauses.collect(), |first, last| p.catalog_applies_and(CatalogAppliesAnd { first, last }).to_string());
    p.catalog_applies_only(&clauses).to_string()
}

/// When an option applies: a group of boxes for each dimension it depends on, and the choice of one
/// more. Add and Remove post the form back, as its label rows do.
#[component(css = CatalogDialog)]
fn OptionRule<'a, I: Id>(
    t: Cat,
    p: Pilot,
    input: &'a OptionInput,
    names: &'a RuleNames,
    errors: &'a Within<'a, I>,
) -> impl Render {
    let f = OptionInput::FIELDS;
    let rule = input.rule();
    html! {
        <fieldset class={Labels}>
            <legend>{p.catalog_applies()}</legend>
            <p>{if rule.is_empty() { p.catalog_applies_always() } else { p.catalog_applies_all() }}</p>
            for clause in &rule {
                let dimension = names.dimension(&clause.dimension_id);
                <fieldset class={Labels}>
                    <legend>{dimension}</legend>
                    <input type="hidden" name={f.rule_dimension} value={&clause.dimension_id}>
                    <div class={Checks}>
                        for (option, label, named) in names.options(clause) {
                            let value = format!("{}={option}", clause.dimension_id);
                            <label class={Check}>
                                <input type="checkbox" name={f.rule_option} value={&value} checked={named}>
                                {label}
                            </label>
                        }
                    </div>
                    <div>
                        <button
                            type="submit"
                            class={small::outline()}
                            name={f.rerule}
                            value={&clause.dimension_id}
                            formnovalidate
                        >
                            {p.catalog_applies_remove(dimension).to_string()}
                        </button>
                    </div>
                </fieldset>
            }
            <div class={(Row, RuleRow)}>
                <RecordPick
                    label={p.catalog_applies_add()}
                    typed={t.blueprint_dimension_id()}
                    choose={p.catalog_choose_dimension()}
                    name={f.rule_add}
                    records={&names.choices}
                    value={&input.rule_add}
                    errors={errors}
                />
                <button type="submit" class={small::outline()} name={f.rerule} value="add" formnovalidate>
                    {t.dimension_add()}
                </button>
            </div>
        </fieldset>
    }
}

/// An option's add or edit form: its code, a number, its labels, one row per locale, and when it
/// applies. Add Label and Remove post the form back to be drawn with a row more or less (no script,
/// nothing written); the hidden first button is the form's default, so Enter in a field submits it
/// rather than removing the first row. A rule that takes combinations away comes back once with what
/// that does, and is saved when it is submitted again.
#[component(css = CatalogDialog)]
pub fn OptionForm<'a, I: Id + AttrValue + Copy>(
    t: Cat,
    p: Pilot,
    id: I,
    action: &'a str,
    add: bool,
    form: &'a Draft<OptionInput>,
    names: &'a RuleNames,
) -> impl Patch {
    let f = OptionInput::FIELDS;
    let (i, e) = (&form.input, form.errors.within(id));
    let labels = i.labels();
    let warns = !i.told.is_empty() && i.narrows() && i.warned().is_none();
    let submit = match (add, warns) {
        (true, _) => t.dimension_add(),
        (false, true) => p.catalog_applies_save(),
        (false, false) => t.dimension_save(),
    };
    html! {
        <form class={Form} id={id} method="post" action={action} data-patch>
            <button type="submit" class={Default} tabindex="-1" aria-hidden="true">{submit}</button>
            {form.errors.form_message()}
            if add {
                <input type="hidden" name={f.option_id} value={&i.option_id}>
            }
            <Input label={t.dimension_code()} name={f.code} value={&i.code} errors={&e} />
            <Input label={t.dimension_numeric_value_optional()} name={f.numeric_value} value={&i.numeric_value} errors={&e} />
            <fieldset class={Labels}>
                <legend>{t.dimension_labels()}</legend>
                for (row, (locale, value)) in labels.iter().enumerate() {
                    <div class={Row}>
                        <label class={Field}>
                            <span class={Label}>{t.dimension_locale()}</span>
                            <input type="text" name={f.label_locale} value={*locale}>
                        </label>
                        <label class={Field}>
                            <span class={Label}>{t.dimension_label()}</span>
                            <input type="text" name={f.label_value} value={*value}>
                        </label>
                        <button type="submit" class={small::outline()} name={f.relabel} value={row} formnovalidate>
                            {t.dimension_remove()}
                        </button>
                    </div>
                }
                <div>
                    <button type="submit" class={small::outline()} name={f.relabel} value="add" formnovalidate>
                        {t.dimension_add_label()}
                    </button>
                </div>
            </fieldset>
            <OptionRule t={t} p={p} input={i} names={names} errors={&e} />
            if !add {
                <input type="hidden" name={f.seen} value={&i.seen}>
                <input type="hidden" name={f.told} value={&i.told}>
            }
            if warns {
                <Alert variant={AlertVariant::Warning} emphasis={AlertEmphasis::Soft}>
                    <strong>{p.catalog_applies_narrower()}</strong>
                    <p>{p.catalog_applies_narrower_effect()}</p>
                </Alert>
            }
            <div class={Footer}>
                <button type="submit" class={primary()}>{submit}</button>
            </div>
        </form>
    }
}

/// The order of a dimension's options, as ids separated by commas.
#[component(css = CatalogDialog)]
pub fn ReorderForm<'a, I: Id + AttrValue + Copy>(t: Cat, id: I, action: &'a str, form: &'a Draft<ReorderInput>) -> impl Patch {
    let f = ReorderInput::FIELDS;
    let (i, e) = (&form.input, form.errors.within(id));
    html! {
        <form class={Form} id={id} method="post" action={action} data-patch>
            {form.errors.form_message()}
            <Input label={t.dimension_option_ids()} name={f.option_ids} value={&i.option_ids} errors={&e} />
            <div class={Footer}>
                <button type="submit" class={primary()}>{t.dimension_save_2()}</button>
            </div>
        </form>
    }
}

/// What a write did, after the page it sent the browser to (admin-web's toasts): corten-ui's
/// toaster, its message gone after five seconds, placed at the corner of the page. It also says a
/// `data-patch` submit that got no answer (`corten:error`), which admin-web left to the browser; the
/// toaster marks that text `data-failed`, and the stylesheet draws it as a failure.
#[component(css = CatalogDialog)]
pub fn Toasts<'a>(p: Pilot, notice: Option<&'a String>) -> impl Render {
    let (close, not_sent) = (p.catalog_close(), p.catalog_not_sent());
    let message = notice.map(|n| n as &dyn Render);
    html! {
        <div class={Toasts}>
            <Toaster close={&close} seconds={5} toast={Toast { message, failed: false }} failed={&not_sent} />
        </div>
    }
}
