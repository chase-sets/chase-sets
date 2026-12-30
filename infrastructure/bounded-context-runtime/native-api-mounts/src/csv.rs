//! The lines of a CSV file, as the TypeScript routes write them. Their files differ in which cells
//! have quotes and in whether a spreadsheet is kept from reading a cell as a formula.

use bytes::Bytes;

pub const MEDIA: &str = "text/csv; charset=utf-8";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Quotes {
    Always,
    /// Around a cell that holds a quote, a comma or the end of a line.
    Needed,
}

#[derive(Clone, Copy, Debug)]
pub struct Style {
    pub quotes: Quotes,
    /// A cell that begins with one of these gets an apostrophe before it.
    pub guarded: &'static [char],
}

/// Lines with a line feed between them and none behind the last.
#[derive(Debug)]
pub struct Lines {
    style: Style,
    text: String,
    is_first: bool,
}

impl Lines {
    /// Those a file begins with.
    pub fn new(style: Style) -> Self {
        Self {
            style,
            text: String::new(),
            is_first: true,
        }
    }

    /// Those that follow others.
    pub fn more(style: Style) -> Self {
        Self {
            is_first: false,
            ..Self::new(style)
        }
    }

    pub fn add<T: AsRef<str>>(&mut self, cells: impl IntoIterator<Item = T>) {
        if !std::mem::take(&mut self.is_first) {
            self.text.push('\n');
        }
        for (at, cell) in cells.into_iter().enumerate() {
            if at > 0 {
                self.text.push(',');
            }
            self.cell(cell.as_ref());
        }
    }

    fn cell(&mut self, cell: &str) {
        let is_quoted =
            self.style.quotes == Quotes::Always || cell.contains(['"', ',', '\r', '\n']);
        if is_quoted {
            self.text.push('"');
        }
        if cell.starts_with(self.style.guarded) {
            self.text.push('\'');
        }
        if is_quoted {
            for (at, part) in cell.split('"').enumerate() {
                if at > 0 {
                    self.text.push_str("\"\"");
                }
                self.text.push_str(part);
            }
            self.text.push('"');
        } else {
            self.text.push_str(cell);
        }
    }

    pub fn into_bytes(self) -> Bytes {
        self.text.into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const CELLS: [&str; 8] = ["", "a b", "a,b", "\"", "a\"\"b", "=1,\"2\"", "-1", "\r\n"];

    fn line(quotes: Quotes, guarded: &'static [char]) -> Bytes {
        let mut lines = Lines::new(Style { quotes, guarded });
        lines.add(CELLS);
        lines.into_bytes()
    }

    #[test]
    fn a_cell_has_quotes_where_the_file_wants_them() {
        let needed = "=1,\"2\"".replace('"', "\"\"");
        assert_eq!(
            line(Quotes::Needed, &[]),
            format!(r#",a b,"a,b","""","a""""b","{needed}",-1,"{}""#, "\r\n")
        );
        assert_eq!(
            line(Quotes::Always, &[]),
            format!(
                r#""","a b","a,b","""","a""""b","{needed}","-1","{}""#,
                "\r\n"
            )
        );
    }

    #[test]
    fn a_formula_is_kept_from_being_one() {
        assert_eq!(
            line(Quotes::Needed, &['=', '-', '\r']),
            format!(r#",a b,"a,b","""","a""""b","'=1,""2""",'-1,"'{}""#, "\r\n")
        );
    }

    #[test]
    fn lines_have_an_end_between_them_only() {
        let style = Style {
            quotes: Quotes::Needed,
            guarded: &[],
        };
        let (mut first, mut more) = (Lines::new(style), Lines::more(style));
        first.add(["a", "b"]);
        first.add([""; 0]);
        more.add(["c"]);
        more.add(["d"]);
        assert_eq!(first.into_bytes(), "a,b\n");
        assert_eq!(more.into_bytes(), "\nc\nd");
        assert!(Lines::more(style).into_bytes().is_empty());
    }
}
