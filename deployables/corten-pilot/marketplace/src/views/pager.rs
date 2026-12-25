//! A long list's pages, as links: Previous, the numbers, Next. Orders, sign-ins and an account's
//! reviews all draw their pages with it.
use corten::prelude::*;
use platform::buttons::{outline, primary};

use crate::text::Pilot;

/// The page numbers shown: all of them up to seven, else the first, the last and the ones beside the
/// current, with a gap (`None`) where some are left out.
fn page_range(page: u64, pages: u64) -> Vec<Option<u64>> {
    if pages <= 7 {
        return (1..=pages).map(Some).collect();
    }
    let mut out = vec![Some(1)];
    if page > 3 {
        out.push(None);
    }
    out.extend((page.saturating_sub(1).max(2)..=(page + 1).min(pages - 1)).map(Some));
    if page + 2 < pages {
        out.push(None);
    }
    out.push(Some(pages));
    out
}

/// The pages of a list on `page` of `pages`, each at `href`.
#[component(css)]
pub fn Pager<F: Fn(u64) -> String>(p: Pilot, page: u64, pages: u64, href: F) -> impl Render {
    html! {
        <nav class={Pager} aria-label={p.account_pagination()}>
            if page > 1 {
                <a class={outline()} href={&href(page - 1)}>{p.account_previous_page()}</a>
            }
            <ul class={Numbers}>
                for number in &page_range(page, pages) {
                    <li>
                        match number {
                            Some(n) => {
                                <a
                                    class={if *n == page { primary() } else { outline() }}
                                    href={&href(*n)}
                                    aria-current={(*n == page).then_some("page")}
                                    aria-label={&p.account_page_number(*n).to_string()}
                                >
                                    {*n}
                                </a>
                            }
                            None => { <span aria-hidden="true">"\u{2026}"</span> }
                        }
                    </li>
                }
            </ul>
            if page < pages {
                <a class={outline()} href={&href(page + 1)}>{p.account_next_page()}</a>
            }
        </nav>
    }
}

#[cfg(test)]
mod tests {
    use super::page_range;

    #[test]
    fn a_long_list_shows_its_first_and_last_pages_and_the_ones_beside_this_one() {
        assert_eq!(page_range(1, 3), [Some(1), Some(2), Some(3)]);
        assert_eq!(page_range(1, 9), [Some(1), Some(2), None, Some(9)]);
        assert_eq!(page_range(5, 9), [Some(1), None, Some(4), Some(5), Some(6), None, Some(9)]);
        assert_eq!(page_range(9, 9), [Some(1), None, Some(8), Some(9)]);
    }
}
