use super::*;
use flate2::read::ZlibDecoder;
use std::io::Read;

/// A PDF of these objects, numbered from 1. Its end names the first as the catalog.
fn file(objects: &[&str]) -> Vec<u8> {
    let mut file = "%PDF-1.4\n".to_owned();
    for (at, said) in objects.iter().enumerate() {
        file += &format!("{} 0 obj\n{said}\nendobj\n", at + 1);
    }
    (file + "trailer\n<< /Size 9 /Root 1 0 R >>\nstartxref\n0\n%%EOF\n").into_bytes()
}

const CATALOG: &str = "<< /Type /Catalog /Pages 2 0 R >>";
const TREE: &str = "<< /Type /Pages /Kids [3 0 R] /Count 1 >>";
const PAGE: &str = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 288 432] /Contents 4 0 R /Rotate 90 \
                    /Resources << /Font << /F1 5 0 R >> >> >>";
const DRAWN: &str = "<< /Length 9 >>\nstream\nq (a) Q\n%\nendstream";
const FONT: &str = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Note (4 0 R \\) [) >>";

fn label() -> Vec<u8> {
    file(&[CATALOG, TREE, PAGE, DRAWN, FONT])
}

fn packed(said: &[u8]) -> Vec<u8> {
    let mut out = ZlibEncoder::new(Vec::new(), Compression::default());
    out.write_all(said).unwrap();
    out.finish().unwrap()
}

fn stream(said: &str, content: &[u8]) -> Vec<u8> {
    let head = format!("<< /Length {} {said} >>\nstream\n", content.len());
    [head.as_bytes(), content, b"\nendstream"].concat()
}

/// As [`file`], of what may be no text.
fn bytes(objects: &[&[u8]], end: &str) -> Vec<u8> {
    let mut file = b"%PDF-1.5\n".to_vec();
    for (at, said) in objects.iter().enumerate() {
        file.extend(format!("{} 0 obj\n", at + 1).as_bytes());
        file.extend_from_slice(said);
        file.extend(b"\nendobj\n");
    }
    file.extend(end.as_bytes());
    file
}

fn sheet_of(size: Size, documents: &[&[u8]]) -> Result<Vec<u8>, Unreadable> {
    let mut sheet = Sheet::new(size);
    for document in documents {
        let kind = Kind::of(document).ok_or(Unreadable)?;
        let before = sheet.len();
        sheet.add(kind, document)?;
        assert!(sheet.len() - before <= kind.cost(document), "it costs more");
    }
    Ok(sheet.finish())
}

/// What is drawn on each page of a sheet, as this reads any PDF, with the page's sides and what it draws.
fn drawn(sheet: &[u8]) -> Vec<(String, String)> {
    let document = Document::read(sheet).unwrap();
    let pages = document.pages(MOST_PAGES).unwrap();
    let pages = pages.iter().map(|page| {
        let [left, bottom, right, top] = page.edges;
        assert_eq!((left, bottom), (0.0, 0.0));
        let Contents::One(content) = page.contents else {
            panic!("a page of a sheet draws one thing")
        };
        let content = String::from_utf8(content.content.unwrap().to_vec()).unwrap();
        (format!("{right}x{top}"), content)
    });
    pages.collect()
}

fn text(sheet: &[u8]) -> String {
    String::from_utf8_lossy(sheet).into_owned()
}

#[test]
fn a_label_is_placed_on_a_page_of_its_stock() {
    let sheet = sheet_of(Size::Parcel, &[&label()]).unwrap();
    let whole = ("288x432".to_owned(), "q 1 0 0 1 0 0 cm /L Do Q".to_owned());
    assert_eq!(drawn(&sheet), [whole]);
    let said = text(&sheet);
    // Its turning is not taken over, as the TypeScript does not.
    assert!(!said.contains("/Rotate"));
    assert!(said.contains("/BBox [0 0 288 432] /Matrix [1 0 0 1 -0 -0] /Resources"));
    // What it draws and its font are there, and words in a text are left alone.
    assert!(said.contains("stream\nq (a) Q\n%\nendstream"));
    assert!(said.contains("/Note (4 0 R \\) [)"));
    assert!(said.contains("/Title (Labels 4x6) /Creator (Chase Sets)"));

    // An envelope's label is wide, and this one is not.
    let sheet = sheet_of(Size::Letter, &[&label()]).unwrap();
    let [(sides, said)] = &drawn(&sheet)[..] else {
        panic!("one page")
    };
    assert_eq!(sides, "504x216");
    // 432 wide and 288 high once turned: 216 / 288 of it fits, centred.
    assert_eq!(said, "q 0 0.75 -0.75 0 414 0 cm /L Do Q");
}

#[test]
fn a_page_is_drawn_from_where_it_begins() {
    let page = PAGE.replace("[0 0 288 432]", "[10 20 298 452]");
    let sheet = sheet_of(Size::Parcel, &[&file(&[CATALOG, TREE, &page, DRAWN, FONT])]);
    let sheet = sheet.unwrap();
    assert!(text(&sheet).contains("/BBox [10 20 298 452] /Matrix [1 0 0 1 -10 -20]"));
    assert_eq!(drawn(&sheet)[0].1, "q 1 0 0 1 0 0 cm /L Do Q");
}

#[test]
fn labels_stand_in_their_order_with_every_page() {
    let tree = "<< /Type /Pages /Kids [6 0 R 3 0 R] /MediaBox [0 0 144 216] \
                /Resources << /Font << /F1 5 0 R >> >> >>";
    let more = "<< /Type /Pages /Kids [7 0 R 8 0 R] >>";
    let one = |sides: &str| format!("<< /Type /Page {sides} /Contents 4 0 R >>");
    let two = file(&[
        CATALOG,
        tree,
        &one("/MediaBox [0 0 288 432]"),
        DRAWN,
        FONT,
        more,
        &one(""),
        &one("/MediaBox [0 0 432 288]"),
    ]);
    let sheet = sheet_of(Size::Parcel, &[&two, &label()]).unwrap();
    let said: Vec<String> = drawn(&sheet).into_iter().map(|(_, said)| said).collect();
    let right = [
        "q 2 0 0 2 0 0 cm /L Do Q",
        "q 0 1 -1 0 288 0 cm /L Do Q",
        "q 1 0 0 1 0 0 cm /L Do Q",
        "q 1 0 0 1 0 0 cm /L Do Q",
    ];
    assert_eq!(said, right);
    // The three pages share the font and what names it.
    assert_eq!(text(&sheet).matches("/BaseFont").count(), 2);
}

#[test]
fn what_is_packed_is_read() {
    let tree = "<< /Type /Pages /Kids [3 0 R] /Count 1 >>";
    let page = "<< /Type /Page /MediaBox 7 0 R /Contents [4 0 R 5 0 R] /Resources 8 0 R >>";
    let members = [CATALOG, tree, page, "[0 0 288 432]", "<< >>"];
    let mut heads = String::new();
    let mut said = String::new();
    for (id, member) in [1, 2, 3, 7, 8].into_iter().zip(members) {
        heads += &format!("{id} {} ", said.len());
        said += &format!("{member} ");
    }
    let all = packed(format!("{heads}{said}").as_bytes());
    let about = format!(
        "/Type /ObjStm /N 5 /First {} /Filter /FlateDecode",
        heads.len()
    );
    let half = packed(b"q (a) Tj");
    let objects = [
        b"null".to_vec(),
        b"null".to_vec(),
        b"null".to_vec(),
        stream("/Filter [/Fl#61teDecode]", &half),
        stream("", b"Q"),
        stream(&about, &all),
        // No number says how long this one is.
        b"null".to_vec(),
    ];
    let objects: Vec<&[u8]> = objects.iter().map(Vec::as_slice).collect();
    // The end is a stream too, and its table is not looked at.
    let end = "9 0 obj\n<< /Type /XRef /Root 1 0 R /Length 3 >>\nstream\n\u{1}\u{2}\u{3}\nendstream\nendobj\n";
    let mut read = bytes(&objects, end);
    // What is written later counts, so the packed ones have to come last.
    let last = objects[5];
    read.extend(b"6 0 obj\n");
    read.extend_from_slice(last);
    read.extend(b"\nendobj\n");
    let sheet = sheet_of(Size::Parcel, &[&read]).unwrap();
    let document = Document::read(&sheet).unwrap();
    let forms = (1..20).filter_map(|id| document.object((id, 0)));
    let forms: Vec<_> = forms
        .filter(|object| text(object.said).contains("/Form"))
        .collect();
    let [form] = &forms[..] else {
        panic!("one form")
    };
    let mut joined = String::new();
    let mut content = ZlibDecoder::new(form.content.unwrap());
    content.read_to_string(&mut joined).unwrap();
    assert_eq!(joined, "q (a) Tj\nQ\n");
}

#[test]
fn a_stream_ends_where_it_does_whatever_it_says() {
    let ends = [
        ("7", "7 >>\nstream\nq (a) Q\nendstream"),
        ("9999999", "7 >>\nstream\nq (a) Q\nendstream"),
        ("-1", "7 >>\nstream\nq (a) Q\nendstream"),
        ("6 0 R", "7 >>\nstream\nq (a) Q\nendstream"),
        // The line's end belongs to what is drawn when it says so.
        ("9", "9 >>\nstream\nq (a) Q\r\n\nendstream"),
    ];
    for (length, right) in ends {
        let drawn = format!("<< /Length {length} >>\nstream\r\nq (a) Q\r\nendstream");
        let read = file(&[CATALOG, TREE, PAGE, &drawn, FONT]);
        let sheet = text(&sheet_of(Size::Parcel, &[&read]).unwrap());
        assert!(sheet.contains(&format!("/Length {right}")), "{length}");
    }
}

#[test]
fn a_document_that_cannot_be_printed_whole_is_none() {
    let with = |at: usize, said: &str| {
        let mut objects = [CATALOG, TREE, PAGE, DRAWN, FONT];
        objects[at] = said;
        file(&objects)
    };
    let end = |label: Vec<u8>, from: &str, to: &str| text(&label).replace(from, to).into_bytes();
    let whole = label();
    for (what, damaged) in [
        ("nothing", b"%PDF-1.4\n".to_vec()),
        ("half", whole[..whole.len() / 2].to_vec()),
        ("no pages", with(1, "<< /Type /Pages /Kids [] >>")),
        ("a page that is not there", with(1, "<< /Kids [30 0 R] >>")),
        ("no content", with(3, "null")),
        ("content that is no stream", with(3, "<< /Length 9 >>")),
        ("no sides", with(2, "<< /Type /Page /Contents 4 0 R >>")),
        (
            "too few sides",
            with(2, "<< /MediaBox [0 0 1] /Contents 4 0 R >>"),
        ),
        (
            "no width",
            with(2, "<< /MediaBox [5 0 5 9] /Contents 4 0 R >>"),
        ),
        (
            "a password",
            end(whole.clone(), "/Size 9", "/Encrypt 5 0 R"),
        ),
        (
            "a page twice, by way of itself",
            with(1, "<< /Kids [2 0 R] >>"),
        ),
    ] {
        assert!(sheet_of(Size::Parcel, &[&damaged]).is_err(), "{what}");
    }
    assert!(Kind::of(b"<html>").is_none());
    // No catalog is named, and there is one.
    let unnamed = end(whole, "/Root 1 0 R", "");
    assert!(sheet_of(Size::Parcel, &[&unnamed]).is_ok());
}

/// Each takes little to send, and would take far more than that to read by whoever believes it.
#[test]
fn a_document_that_asks_for_more_than_it_is_gets_nothing() {
    let bomb = |said: Vec<u8>, about: &str| {
        let content = packed(&said);
        assert!(content.len() < 200_000);
        let about = format!("{about} /Filter /FlateDecode");
        let objects = [
            CATALOG.as_bytes().to_vec(),
            TREE.as_bytes().to_vec(),
            PAGE.replace("4 0 R", "[4 0 R 4 0 R]").into_bytes(),
            stream(&about, &content),
        ];
        let objects: Vec<&[u8]> = objects.iter().map(Vec::as_slice).collect();
        bytes(&objects, "trailer << /Root 1 0 R >>")
    };
    // Compressed a thousandfold, as what is drawn and as objects.
    assert!(sheet_of(Size::Parcel, &[&bomb(vec![b' '; 100 << 20], "")]).is_err());
    let all = vec![b' '; 100 << 20];
    assert!(Document::read(&bomb(all, "/Type /ObjStm /N 1 /First 9")).is_none());
    // Many objects that all begin in one long list: each ends where the next begins, so none is long.
    let heads: String = (10..5_010).map(|id| format!("{id} 0 ")).collect();
    let list = format!("[{}]", "0 ".repeat(100_000));
    let about = format!("/Type /ObjStm /N 5000 /First {}", heads.len());
    let read = bomb(format!("{heads}{list}").into_bytes(), &about);
    assert!(Document::read(&read).is_some());
    // A length that stands in such a stream is not looked up there, and the stream ends where it says.
    let content = packed(&vec![b'['; 100 << 20]);
    let about = "/Type /ObjStm /N 1 /First 4 /Filter /FlateDecode";
    let far = "<< /Length 6 0 R >>\nstream\nq Q\nendstream";
    let parts = [CATALOG, TREE, PAGE, far, FONT];
    let read = [file(&parts), b"9 0 obj ".to_vec(), stream(about, &content)].concat();
    assert!(Document::read(&read).is_none());
    assert!(text(&sheet_of(Size::Parcel, &[&file(&parts)]).unwrap()).contains("\nq Q\n"));
    // All streams of objects together say no more than one may, and so do all that pages are made of.
    let some = |many: usize| {
        let content = packed(&[&b"50 0 "[..], &vec![b' '; 900_000]].concat());
        let about = "/Type /ObjStm /N 1 /First 5 /Filter /FlateDecode";
        let more = (0..many).flat_map(|id| {
            let head = format!("{} 0 obj ", 60 + id).into_bytes();
            [head, stream(about, &content)].concat()
        });
        [label(), more.collect()].concat()
    };
    assert!(Document::read(&some(2)).is_some());
    assert!(Document::read(&some(3)).is_none());
    let times = |many: usize| {
        let page = PAGE.replace("4 0 R", &format!("[{}]", "4 0 R ".repeat(many)));
        let drawn = stream("/Filter /FlateDecode", &packed(&vec![b' '; 1 << 20]));
        let parts = [
            CATALOG.as_bytes(),
            TREE.as_bytes(),
            page.as_bytes(),
            &drawn,
            FONT.as_bytes(),
        ];
        bytes(&parts, "trailer << /Root 1 0 R >>")
    };
    assert!(sheet_of(Size::Parcel, &[&times(3)]).is_ok());
    assert!(sheet_of(Size::Parcel, &[&times(5)]).is_err());
    // More objects than a label has.
    let many: String = (10..30_010).map(|id| format!("{id} 0 ")).collect();
    let about = format!("/Type /ObjStm /N 30000 /First {}", many.len());
    assert!(Document::read(&bomb(format!("{many}0").into_bytes(), &about)).is_none());

    // Deeper than any value goes, and never ending.
    let deep = |many: usize| format!("{}{}", "[".repeat(many), "]".repeat(many));
    let font = |said: &str| file(&[CATALOG, TREE, PAGE, DRAWN, said]);
    assert!(sheet_of(Size::Parcel, &[&font(&deep(128))]).is_ok());
    let lost = sheet_of(Size::Parcel, &[&font(&deep(129))]).unwrap();
    assert!(text(&lost).contains("/F1 null"));
    let open = |what: &str| {
        let many: String = (10..20_000)
            .map(|id| format!("{id} 0 obj {what} "))
            .collect();
        [label(), many.into_bytes()].concat()
    };
    for what in ["[", "<<", "(", "<", "<< /Length 5 >> stream", "1 2 3"] {
        let _ = Document::read(&open(what));
    }

    // Every page draws the same, which a sheet has once for each.
    let content = "q ".repeat(50_000);
    let drawn = format!("<< /Length 100000 >>\nstream\n{content}\nendstream");
    let kids = |many: usize| -> String { (10..10 + many).map(|id| format!("{id} 0 R ")).collect() };
    let of = |many: usize| {
        let tree = format!("<< /Kids [{}] >>", kids(many));
        let pages: String = (10..10 + many)
            .map(|id| format!("{id} 0 obj {PAGE} endobj "))
            .collect();
        let read = file(&[CATALOG, &tree, "null", &drawn, FONT]);
        [read, pages.into_bytes()].concat()
    };
    assert!(sheet_of(Size::Parcel, &[&of(3)]).is_ok());
    assert!(sheet_of(Size::Parcel, &[&of(200)]).is_err());
}

#[test]
fn a_sheet_has_so_many_pages_and_no_more() {
    let label = label();
    let mut sheet = Sheet::new(Size::Parcel);
    for _ in 0..MOST_PAGES {
        sheet.add(Kind::Pdf, &label).unwrap();
    }
    assert!(sheet.add(Kind::Pdf, &label).is_err());
    assert_eq!(drawn(&sheet.finish()).len(), MOST_PAGES);
}

fn image(kind: png::ColorType, depth: png::BitDepth, sides: [u32; 2], points: &[u8]) -> Vec<u8> {
    let mut file = Vec::new();
    let mut encoder = png::Encoder::new(&mut file, sides[0], sides[1]);
    encoder.set_color(kind);
    encoder.set_depth(depth);
    if kind == png::ColorType::Indexed {
        encoder.set_palette(vec![0, 0, 0, 255, 255, 255]);
    }
    let mut writer = encoder.write_header().unwrap();
    writer.write_image_data(points).unwrap();
    writer.finish().unwrap();
    file
}

fn unpacked(packed: &[u8]) -> Vec<u8> {
    let mut all = Vec::new();
    ZlibDecoder::new(packed).read_to_end(&mut all).unwrap();
    all
}

#[test]
fn an_image_is_drawn_with_what_is_seen_of_it() {
    use png::{BitDepth::*, ColorType::*};
    for (kind, depth, points, color, right, alpha) in [
        (
            Grayscale,
            One,
            vec![0b0100_0000, 0b1000_0000],
            "/DeviceGray",
            vec![0, 255, 255, 0],
            None,
        ),
        (
            Grayscale,
            Eight,
            vec![1, 2, 3, 4],
            "/DeviceGray",
            vec![1, 2, 3, 4],
            None,
        ),
        (
            Indexed,
            Two,
            vec![0b0001_0000, 0b0100_0000],
            "/DeviceRGB",
            vec![0, 0, 0, 255, 255, 255, 255, 255, 255, 0, 0, 0],
            None,
        ),
        (
            Rgb,
            Sixteen,
            (0..24).collect(),
            "/DeviceRGB",
            (0..24).step_by(2).collect(),
            None,
        ),
        (
            GrayscaleAlpha,
            Eight,
            vec![1, 255, 2, 255, 3, 255, 4, 255],
            "/DeviceGray",
            vec![1, 2, 3, 4],
            None,
        ),
        (
            GrayscaleAlpha,
            Eight,
            vec![1, 255, 2, 0, 3, 255, 4, 9],
            "/DeviceGray",
            vec![1, 2, 3, 4],
            Some(vec![255, 0, 255, 9]),
        ),
    ] {
        let file = image(kind, depth, [2, 2], &points);
        let shown = images::png(&file).unwrap();
        assert_eq!((shown.width, shown.height, shown.color), (2, 2, color));
        assert_eq!(unpacked(&shown.content), right, "{kind:?} {depth:?}");
        assert_eq!(shown.alpha.as_deref().map(unpacked), alpha);
    }
    let file = image(Rgba, Eight, [4, 2], &[9; 32]);
    let sheet = sheet_of(Size::Parcel, &[&file]).unwrap();
    // It lies the other way than the page, and is as large as one point each way until it is drawn.
    assert_eq!(drawn(&sheet)[0].1, "q 0 288 -144 0 216 72 cm /L Do Q");
    assert!(text(&sheet).contains("/SMask"));
    // One that ends early would be printed with half of its bars.
    for cut in [30, file.len() / 2, file.len() - 14] {
        assert!(images::png(&file[..cut]).is_none(), "{cut}");
    }
}

#[test]
fn an_image_larger_than_any_label_is_none() {
    let mut file = image(
        png::ColorType::Grayscale,
        png::BitDepth::Eight,
        [2, 2],
        &[0; 4],
    );
    file[16..24].copy_from_slice(&[0, 0, 0x40, 0, 0, 0, 0x40, 0]);
    assert!(images::png(&file).is_none());
    file[16..24].fill(0xff);
    assert!(images::png(&file).is_none());
    assert!(images::png_cost(&file) > 1 << 30);
    // A label of 4 by 6 inches at 300 to the inch costs little, for it is read by rows.
    file[16..24].copy_from_slice(&[0, 0, 0x04, 0xb0, 0, 0, 0x07, 0x08]);
    assert!(images::png_cost(&file) < 3 << 20);
}

#[test]
fn a_jpeg_goes_on_a_sheet_as_it_is() {
    let jpeg = |inks: u8| {
        let start = [0xff, 0xd8, 0xff, 0xe0, 0, 4, 1, 2, 0xff, 0xc0, 0, 11, 8];
        [&start[..], &[0, 6, 0, 4, inks, 0xff, 0xd9]].concat()
    };
    for (inks, color) in [
        (1, "/DeviceGray"),
        (3, "/DeviceRGB"),
        (4, "/DeviceCMYK /Decode"),
    ] {
        let file = jpeg(inks);
        let shown = images::jpeg(&file).unwrap();
        assert_eq!((shown.width, shown.height), (4, 6));
        assert!(shown.color.starts_with(color));
        assert_eq!(shown.content, file);
    }
    assert!(images::jpeg(&jpeg(2)).is_none());
    assert!(images::jpeg(&jpeg(3)[..15]).is_none());
    assert!(images::jpeg(&[0xff, 0xd8, 0xff, 0xe0, 0, 0]).is_none());
    let sheet = sheet_of(Size::Parcel, &[&jpeg(3)]).unwrap();
    assert_eq!(drawn(&sheet)[0].1, "q 288 0 0 432 0 0 cm /L Do Q");
}
