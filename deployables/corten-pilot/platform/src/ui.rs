// corten ui 0.1.0
//! The UI kit's components, which `corten ui add` copied into `src/ui/`, styled by the design
//! system's tokens: the kit's theme names (`tokens/ui.tokens.json`, written by
//! scripts/export.mjs) are references to the design system's, in the one resolver
//! [`crate::theme`] reads, so the dark theme reaches them too. They are the pilot's to change;
//! `corten ui diff` shows how they differ from the kit.

use corten::Component;

pub mod accordion;
pub mod alert;
pub mod appearance;
pub mod avatar;
pub mod badge;
pub mod breadcrumb;
pub mod button;
pub mod card;
pub mod checkbox;
pub mod checkboxes;
pub mod chip;
pub mod combobox;
pub mod dialog;
pub mod dropdown_menu;
pub mod empty_state;
pub mod field;
pub mod icon;
pub mod input;
pub mod input_group;
pub mod meter;
pub mod missing_picture;
pub mod motion;
pub mod nav_bar;
pub mod orientation;
pub mod pagination;
pub mod phone_summary;
pub mod popover;
pub mod progress;
pub mod radio_group;
pub mod recovery_state;
pub mod segmented;
pub mod select;
pub mod separator;
pub mod sheet;
pub mod skeleton;
pub mod slider;
pub mod stack;
pub mod stats;
pub mod status_dot;
pub mod stepper;
pub mod steps;
pub mod switch;
pub mod tab_strip;
pub mod table;
pub mod tabs;
pub mod textarea;
pub mod toasts;
pub mod visually_hidden;

/// Each component with a stylesheet, after [`crate::theme::TOKENS`]: `App::components(ui::COMPONENTS)`.
pub const COMPONENTS: &[Component] = &[
    accordion::Accordion,
    alert::Alert,
    avatar::Avatar,
    badge::Badge,
    breadcrumb::Breadcrumb,
    button::Button,
    card::Card,
    checkbox::Checkbox,
    checkboxes::Checkboxes,
    chip::Chip,
    combobox::Combobox,
    dialog::Dialog,
    dropdown_menu::DropdownMenu,
    empty_state::EmptyState,
    field::Field,
    icon::Icon,
    input::Input,
    input_group::InputGroup,
    meter::Meter,
    missing_picture::MissingPicture,
    motion::Motion,
    motion::gesture::COMPONENT,
    motion::page::COMPONENT,
    nav_bar::NavBar,
    orientation::OrientationRail,
    pagination::Pagination,
    phone_summary::PhoneSummary,
    popover::Popover,
    progress::Progress,
    radio_group::RadioGroup,
    recovery_state::RecoveryState,
    segmented::Segmented,
    select::Select,
    separator::Separator,
    sheet::Sheet,
    skeleton::Skeleton,
    slider::Slider,
    stack::Stack,
    stats::Stats,
    status_dot::StatusDot,
    stepper::Stepper,
    steps::Steps,
    switch::Switch,
    table::Table,
    tabs::Tabs,
    tab_strip::TabStrip,
    textarea::Textarea,
    toasts::Toasts,
    visually_hidden::VisuallyHidden,
];
