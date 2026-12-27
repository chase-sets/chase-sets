//! What a list's table lies on, around the kit's `Table`: cells with room to read, a quiet header, one
//! line between rows and none after the last. It is the class of the element around the table:
//! `<div class={crate::views::TableSheet::FRAMED}><KitTable layout={TableLayout::Stack}><table>`.
use corten::prelude::*;
use platform::ui::table::{Table as KitTable, TableLayout};

#[component(css)]
pub fn TableSheet(framed: bool, tight: bool) -> impl ClassList {
    (TableSheet, framed.then_some(Framed), tight.then_some(Tight))
}

impl TableSheet {
    /// On the page itself, where the sheet is the box.
    pub const FRAMED: Self = Self { framed: true, tight: false };
    /// In a card or a panel, which is the box already.
    pub const PLAIN: Self = Self { framed: false, tight: false };

    /// For a table of many columns: closer cells, and headings that wrap.
    pub const fn tight(self) -> Self {
        Self { framed: self.framed, tight: true }
    }
}

/// A sheet and its whole table, for rows that are all under `head`. Start each cell with its heading
/// as a `CellLabel`, which is drawn where a phone stacks the row.
#[component(css = TableSheet)]
pub fn SheetRows<'a, C: Render>(sheet: TableSheet, label: &'a str, head: &'a [&'a str], children: C) -> impl Render {
    html! {
        <div class={sheet}>
            <KitTable layout={TableLayout::Stack}>
                <table aria-label={label}>
                    <thead>
                        <tr>
                            for heading in head {
                                <th scope="col">{*heading}</th>
                            }
                        </tr>
                    </thead>
                    <tbody>{children}</tbody>
                </table>
            </KitTable>
        </div>
    }
}
