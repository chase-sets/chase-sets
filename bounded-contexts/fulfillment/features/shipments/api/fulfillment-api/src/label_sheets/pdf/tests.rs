use super::*;
use flate2::{Compression, read::ZlibDecoder, write::ZlibEncoder};
use std::{io::Read, sync::LazyLock};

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

/// Its caller waits.
fn read_of(file: &[u8]) -> Option<Document<'_>> {
    static CALLER: LazyLock<Caller> = LazyLock::new(Caller::default);
    Document::read(file, &CALLER)
}

fn png_read(file: &[u8]) -> Result<Image<'static>, Missed> {
    images::png(file, &Caller::default())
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

fn sheet_of(size: Size, documents: &[&[u8]]) -> Result<Vec<u8>, Missed> {
    let mut sheet = Sheet::new(size, Caller::default());
    for document in documents {
        let kind = Kind::of(document).ok_or(Missed::Damaged)?;
        let before = sheet.len();
        sheet.add(kind, document)?;
        assert!(sheet.len() - before <= kind.growth(document), "it is more");
        assert!(
            kind.growth(document) <= kind.cost(document),
            "it costs more"
        );
    }
    Ok(sheet.finish().concat())
}

/// What is drawn on each page of a sheet, as this reads any PDF, with the page's sides and what it draws.
fn drawn(sheet: &[u8]) -> Vec<(String, String)> {
    let document = read_of(sheet).unwrap();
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
    let document = read_of(&sheet).unwrap();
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
        ("7", "q (a) Q"),
        ("9999999", "q (a) Q"),
        ("-1", "q (a) Q"),
        ("6 0 R", "q (a) Q"),
        // The line's end belongs to what is drawn when it says so.
        ("9", "q (a) Q\r\n"),
    ];
    for (length, right) in ends {
        let drawn = format!("<< /Length {length} >>\nstream\r\nq (a) Q\r\nendstream");
        let read = file(&[CATALOG, TREE, PAGE, &drawn, FONT]);
        let sheet = text(&sheet_of(Size::Parcel, &[&read]).unwrap());
        assert!(
            sheet.contains(&format!("/Length {} ", right.len())),
            "{length}"
        );
        assert!(
            sheet.contains(&format!("\nstream\n{right}\nendstream")),
            "{length}"
        );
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
    assert!(read_of(&bomb(all, "/Type /ObjStm /N 1 /First 9")).is_none());
    // Many objects that begin in one long list: each ends where the next begins, so none is long. Where all
    // begin at one place, none is read.
    for apart in [2, 0] {
        let heads: String = (0..5_000)
            .map(|at| format!("{} {} ", 10 + at, at * apart))
            .collect();
        let list = format!("[{}]", "0 ".repeat(100_000));
        let about = format!("/Type /ObjStm /N 5000 /First {}", heads.len());
        let read = bomb(format!("{heads}{list}").into_bytes(), &about);
        assert_eq!(read_of(&read).is_some(), apart > 0);
    }
    // A length that stands in such a stream is not looked up there, and the stream ends where it says.
    let content = packed(&vec![b'['; 100 << 20]);
    let about = "/Type /ObjStm /N 1 /First 4 /Filter /FlateDecode";
    let far = "<< /Length 6 0 R >>\nstream\nq Q\nendstream";
    let parts = [CATALOG, TREE, PAGE, far, FONT];
    let read = [file(&parts), b"9 0 obj ".to_vec(), stream(about, &content)].concat();
    assert!(read_of(&read).is_none());
    assert!(text(&sheet_of(Size::Parcel, &[&file(&parts)]).unwrap()).contains("\nq Q\n"));
    // All streams of objects together say no more than one may, and so do all that pages are made of.
    let some = |many: usize| {
        let content = packed(&[&b"50 0 "[..], &vec![b' '; 900_000]].concat());
        let about = "/Type /ObjStm /N 1 /First 5 /Filter /FlateDecode";
        let more = (0..many).flat_map(|id| {
            let head = format!("\n{} 0 obj ", 60 + id).into_bytes();
            [head, stream(about, &content)].concat()
        });
        [label(), more.collect()].concat()
    };
    assert!(read_of(&some(2)).is_some());
    assert!(read_of(&some(3)).is_none());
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
    assert!(sheet_of(Size::Parcel, &[&times(1)]).is_ok());
    assert!(sheet_of(Size::Parcel, &[&times(3)]).is_err());
    // More objects than a label has.
    let many: String = (10..30_010).map(|id| format!("{id} 0 ")).collect();
    let about = format!("/Type /ObjStm /N 30000 /First {}", many.len());
    assert!(read_of(&bomb(format!("{many}0").into_bytes(), &about)).is_none());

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
        let _ = read_of(&open(what));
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

/// Each is short, and would keep whoever goes through it busy for minutes.
#[test]
fn a_document_that_leads_to_the_same_again_and_again_is_given_up() {
    let began = std::time::Instant::now();
    // A stream of nothing, in many blocks, that a page draws as often as there is room to say so.
    let blocks = [
        &[0x78, 1][..],
        &[0, 0, 0, 0xff, 0xff].repeat(200_000),
        &[1, 0, 0, 0xff, 0xff, 0, 0, 0, 1],
    ];
    let nothing = stream("/Filter /FlateDecode", &blocks.concat());
    let page = PAGE.replace("4 0 R", &format!("[{}]", "4 0 R ".repeat(100_000)));
    let parts = [CATALOG, TREE, &page].map(str::as_bytes);
    let read = bytes(
        &[parts[0], parts[1], parts[2], &nothing, FONT.as_bytes()],
        "trailer << /Root 1 0 R >>",
    );
    assert!(sheet_of(Size::Parcel, &[&read]).is_err());
    // Streams that all say they end before one long gap, under one number.
    let gaps = "9 0 obj << /Length 9 >> stream\n".repeat(15_000) + &" ".repeat(4 << 20);
    let read = [label(), gaps.into_bytes()].concat();
    let _ = read_of(&read);
    // More of them than a label has objects.
    let again = "9 0 obj null endobj ".repeat(20_001);
    assert!(read_of(&[label(), again.into_bytes()].concat()).is_none());
    // Pages that all have their sides from one long list, or what is drawn from one that says much.
    let long = format!("[0 0 288 432 {}]", "0 ".repeat(2_000_000));
    let kids: String = (10..210).map(|id| format!("{id} 0 R ")).collect();
    let tree = format!("<< /Kids [{kids}] /MediaBox 3 0 R >>");
    let pages: String = (10..210)
        .map(|id| format!("{id} 0 obj << /Contents 4 0 R >> endobj "))
        .collect();
    let read = [
        file(&[CATALOG, &tree, &long, DRAWN, FONT]),
        pages.clone().into_bytes(),
    ]
    .concat();
    assert!(sheet_of(Size::Parcel, &[&read]).is_err());
    let drawn = DRAWN.replace(
        "/Length",
        &format!("/Note [{}] /Length", "0 ".repeat(2_000_000)),
    );
    let tree = tree.replace("3 0 R", "[0 0 288 432]");
    let read = [
        file(&[CATALOG, &tree, "null", &drawn, FONT]),
        pages.into_bytes(),
    ]
    .concat();
    assert!(sheet_of(Size::Parcel, &[&read]).is_err());
    // An object that says more than is written of any.
    let font = format!("<< /Widths [{}] >>", "0 ".repeat(300_000));
    assert!(sheet_of(Size::Parcel, &[&file(&[CATALOG, TREE, PAGE, DRAWN, &font])]).is_err());
    let took = began.elapsed().as_secs();
    assert!(took < 30, "it took {took} s");
}

#[test]
fn objects_that_are_packed_oddly_are_no_document() {
    let of = |heads: &str, said: &str| {
        let about = format!(
            "/Type /ObjStm /N 2 /First {} /Filter /FlateDecode",
            heads.len()
        );
        let all = packed(format!("{heads}{said}").as_bytes());
        let more = [b"9 0 obj ", &stream(&about, &all)[..]].concat();
        read_of(&[label(), more].concat()).is_some()
    };
    assert!(of("20 0 21 5 ", "null null"));
    // Two that begin at one place, and a text that ends behind what is there.
    assert!(!of("20 0 21 0 ", "null"));
    assert!(of("(\\", "null"));
    assert!(of("20 (\\", "null"));
}

#[test]
fn a_page_that_is_there_twice_is_not_left_out() {
    let tree = TREE.replace("[3 0 R]", "[3 0 R 3 0 R]");
    let read = file(&[CATALOG, &tree, PAGE, DRAWN, FONT]);
    assert_eq!(sheet_of(Size::Parcel, &[&read]).err(), Some(Missed::Unread));
}

#[test]
fn a_label_is_let_go_once_its_caller_has_left() {
    let points = vec![0x7f; 4 * 8 * 8];
    // One that is shown as it is packed, and one that is packed again.
    let plain = image(
        png::ColorType::Rgb,
        png::BitDepth::Eight,
        [8, 8],
        &points[..192],
    );
    let clear = image(png::ColorType::Rgba, png::BitDepth::Eight, [8, 8], &points);
    for file in [&label(), &plain, &clear] {
        let caller = Caller::default();
        let kind = Kind::of(file).unwrap();
        let waits = Waits(caller.clone());
        let mut sheet = Sheet::new(Size::Parcel, caller.clone());
        assert_eq!(sheet.add(kind, file), Ok(()));
        drop(waits);
        assert!(sheet.add(kind, file).is_err(), "{kind:?}");
    }
    // In the middle of one as well.
    let caller = Caller::default();
    let file = label();
    let document = Document::read(&file, &caller).unwrap();
    assert!(document.pages(1).is_some());
    drop(Waits(caller.clone()));
    assert!(document.pages(1).is_none());
}

#[test]
fn a_sheet_has_so_many_pages_and_no_more() {
    let label = label();
    let mut sheet = Sheet::new(Size::Parcel, Caller::default());
    for _ in 0..MOST_PAGES {
        sheet.add(Kind::Pdf, &label).unwrap();
    }
    assert!(sheet.add(Kind::Pdf, &label).is_err());
    assert_eq!(drawn(&sheet.finish().concat()).len(), MOST_PAGES);
}

fn image(kind: png::ColorType, depth: png::BitDepth, sides: [u32; 2], points: &[u8]) -> Vec<u8> {
    let mut file = Vec::new();
    let mut encoder = png::Encoder::new(&mut file, sides[0], sides[1]);
    encoder.set_color(kind);
    encoder.set_depth(depth);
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

fn chunk(name: &[u8], said: &[u8]) -> Vec<u8> {
    let named = [name, said].concat();
    let mut crc = flate2::Crc::new();
    crc.update(&named);
    let length = u32::try_from(said.len()).unwrap();
    [
        &length.to_be_bytes()[..],
        &named[..],
        &crc.sum().to_be_bytes(),
    ]
    .concat()
}

/// A PNG of this many points across and down, of this depth, kind and way of passes.
fn png_of(sides: [u32; 2], [depth, kind, passes]: [u8; 3], chunks: &[&[u8]]) -> Vec<u8> {
    let [width, height] = sides.map(u32::to_be_bytes);
    let header = [&width[..], &height, &[depth, kind, 0, 0, passes]].concat();
    let start = b"\x89PNG\r\n\x1a\n";
    [
        &start[..],
        &chunk(b"IHDR", &header),
        &chunks.concat(),
        &chunk(b"IEND", b""),
    ]
    .concat()
}

#[track_caller]
fn is_damaged(file: &[u8]) {
    assert_eq!(png_read(file).err(), Some(Missed::Damaged));
}

#[test]
fn an_image_is_shown_as_it_was_packed() {
    let palette = chunk(b"PLTE", &[1, 2, 3, 254, 255, 0]);
    let none: &[u8] = &[];
    // Two rows of five points, each behind the byte of the way it was prepared in.
    for (shape, others, row, color, values) in [
        ([1, 0, 0], none, 1, "/DeviceGray", 1),
        ([4, 0, 0], none, 3, "/DeviceGray", 1),
        ([8, 0, 0], none, 5, "/DeviceGray", 1),
        ([8, 2, 0], none, 15, "/DeviceRGB", 3),
        (
            [2, 3, 0],
            palette.as_slice(),
            2,
            "[/Indexed /DeviceRGB 1 <010203feff00>]",
            1,
        ),
    ] {
        let depth = shape[0];
        let of = |way: u8| {
            let rows = [vec![4], vec![7; row], vec![way], vec![9; row]].concat();
            let points = packed(&rows);
            let pieces = points.chunks(5).flat_map(|piece| chunk(b"IDAT", piece));
            let file = png_of([5, 2], shape, &[others, &pieces.collect::<Vec<u8>>()]);
            (points, file)
        };
        let (points, file) = of(1);
        let shown = png_read(&file).unwrap();
        assert_eq!((shown.width, shown.height, shown.bits), (5, 2, depth));
        assert_eq!(shown.color, color);
        assert_eq!(shown.content, points);
        assert!(shown.alpha.is_none());
        let said = text(&sheet_of(Size::Parcel, &[&file]).unwrap());
        assert!(said.contains(&format!(
            "/BitsPerComponent {depth} /ColorSpace {color} /Filter /FlateDecode /DecodeParms \
             << /Predictor 15 /Colors {values} /BitsPerComponent {depth} /Columns 5 >>"
        )));
        // There is no sixth way.
        assert_eq!(png_read(&of(5).1).err(), Some(Missed::Unread));
    }
    // More colors than its points can name, and one that is cut off.
    let points = chunk(b"IDAT", &packed(&[0; 4]));
    for colors in [&[0; 9][..], &[0; 5], &[], &[0; 3 * 1_000]] {
        let file = png_of([5, 2], [1, 3, 0], &[&chunk(b"PLTE", colors), &points]);
        assert_eq!(png_read(&file).err(), Some(Missed::Unread));
    }
}

#[test]
fn a_color_that_is_clear_is_not_printed() {
    let palette = chunk(b"PLTE", &[1, 2, 3, 4, 5, 6]);
    let clear = chunk(b"tRNS", &[0]);
    let points = chunk(b"IDAT", &packed(&[0, 0b0100_0000]));
    let file = png_of([2, 1], [1, 3, 0], &[&palette, &clear, &points]);
    let shown = png_read(&file).unwrap();
    assert_eq!(
        (&*shown.color, &*shown.filter),
        ("/DeviceRGB", "/FlateDecode")
    );
    assert_eq!(unpacked(&shown.content), [1, 2, 3, 4, 5, 6]);
    assert_eq!(unpacked(&shown.alpha.unwrap()), [0, 255]);
}

#[test]
fn an_image_is_drawn_with_what_is_seen_of_it() {
    use png::{BitDepth::*, ColorType::*};
    for (kind, depth, points, color, right, alpha) in [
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
        let shown = png_read(&file).unwrap();
        assert_eq!((shown.width, shown.height), (2, 2));
        assert_eq!(shown.color, color);
        assert_eq!(unpacked(&shown.content), right, "{kind:?} {depth:?}");
        assert_eq!(shown.alpha.as_deref().map(unpacked), alpha);
    }
    let file = image(Rgba, Eight, [4, 2], &[9; 32]);
    let sheet = sheet_of(Size::Parcel, &[&file]).unwrap();
    // It lies the other way than the page, and is as large as one point each way until it is drawn.
    assert_eq!(drawn(&sheet)[0].1, "q 0 432 -216 0 252 0 cm /L Do Q");
    assert!(text(&sheet).contains("/SMask"));
    // One that ends early would be printed with half of its bars.
    for cut in [30, file.len() / 2, file.len() - 14] {
        is_damaged(&file[..cut]);
    }
}

#[test]
fn every_kind_of_png_is_as_long_as_it_says() {
    let palette = chunk(b"PLTE", &[0; 6]);
    // What five points by three unpack to: a byte for the filter and the points, for each row or each of a pass.
    let kinds: [([u8; 3], usize, &[u8]); 7] = [
        ([1, 0, 0], 3 * 2, &[]),
        ([16, 0, 0], 3 * 11, &[]),
        ([8, 2, 0], 3 * 16, &[]),
        ([1, 3, 0], 3 * 2, &palette),
        ([8, 4, 0], 3 * 11, &[]),
        ([8, 6, 0], 3 * 21, &[]),
        ([8, 0, 1], 2 + 2 + 2 + 4 + 2 * 3 + 6, &[]),
    ];
    for (shape, length, others) in kinds {
        let of = |length: usize| {
            let points = chunk(b"IDAT", &packed(&vec![0; length]));
            png_of([5, 3], shape, &[others, &points])
        };
        let shown = png_read(&of(length)).unwrap();
        assert_eq!((shown.width, shown.height), (5, 3), "{shape:?}");
        is_damaged(&of(length - 1));
        is_damaged(&of(length + 1));
    }
}

/// The rows of a gray label of 60 points by 90 that do not pack well, each with the byte of its filter.
fn rows() -> Vec<u8> {
    let point = |at: usize| ((at % 61 * at * 7919) >> 4) as u8;
    let is_filter = |at: usize| at.is_multiple_of(61);
    let all = (0..61 * 90).map(|at| if is_filter(at) { 0 } else { point(at) });
    all.collect()
}

#[test]
fn a_png_that_is_cut_off_or_changed_is_damaged() {
    let points = packed(&rows());
    let gray = |chunks: &[&[u8]]| png_of([60, 90], [8, 0, 0], chunks);
    let whole = gray(&[&chunk(b"IDAT", &points)]);
    let shown = png_read(&whole).unwrap();
    assert_eq!(unpacked(&shown.content), rows());
    for cut in 0..whole.len() {
        is_damaged(&whole[..cut]);
    }
    let mut changed = whole.clone();
    changed[100] ^= 1;
    is_damaged(&changed);
    // Each chunk is right here, and the picture in them is not.
    is_damaged(&gray(&[&chunk(b"IDAT", &points[..points.len() / 2])]));
    is_damaged(&gray(&[&chunk(b"IDAT", &points[..points.len() - 1])]));
    let mut summed = points.clone();
    *summed.last_mut().unwrap() ^= 1;
    is_damaged(&gray(&[&chunk(b"IDAT", &summed)]));
    is_damaged(&gray(&[]));

    // In however many pieces, and with whatever notes: those are not looked into.
    let pieces: Vec<u8> = points
        .chunks(7)
        .flat_map(|piece| chunk(b"IDAT", piece))
        .collect();
    let mut note = chunk(b"iTXt", b"a note that never ends");
    *note.last_mut().unwrap() ^= 1;
    let still = chunk(b"acTL", &[0, 0, 0, 1, 0, 0, 0, 0]);
    let mut noted = gray(&[&note, &still, &pieces]);
    noted.extend_from_slice(b"and more behind its end");
    assert_eq!(png_read(&noted).unwrap().content, shown.content);
    for frames in [&[0, 0, 0, 2, 0, 0, 0, 0][..], &[0, 0, 0]] {
        is_damaged(&gray(&[&chunk(b"acTL", frames), &chunk(b"IDAT", &points)]));
    }
    is_damaged(&gray(&[
        &chunk(b"IHDR", &whole[16..29]),
        &chunk(b"IDAT", &points),
    ]));
}

#[test]
fn a_png_says_what_it_is() {
    let points = chunk(b"IDAT", &packed(&rows()));
    for (sides, shape) in [
        ([0, 90], [8, 0, 0]),
        ([60, 0], [8, 0, 0]),
        ([60, 90], [3, 0, 0]),
        ([60, 90], [8, 5, 0]),
        // It has no palette.
        ([60, 90], [8, 3, 0]),
        ([60, 90], [8, 0, 2]),
        ([40_000, 1_001], [8, 0, 0]),
        ([u32::MAX, u32::MAX], [16, 6, 0]),
    ] {
        let file = png_of(sides, shape, &[&points]);
        is_damaged(&file);
        assert!(
            images::png_cost(&file) < 4 << 20,
            "nothing of it is decoded"
        );
    }
}

#[test]
fn a_png_counts_for_what_is_kept_of_it() {
    // A label of 4 by 6 inches at 300 to the inch costs what it is, or little, for it is read by rows.
    let label = |kind| png_of([1200, 1800], [8, kind, 0], &[]);
    assert!(images::png_cost(&label(2)) < 1 << 18);
    assert!(images::png_cost(&label(6)) < 4 << 20);
    // One that is stored in passes is held whole, wherever it says so.
    let passes = png_of([1200, 1800], [8, 0, 1], &[]);
    assert!(images::png_cost(&passes) > 1200 * 1800 * 8);
    let noted = [&passes[..8], &chunk(b"tEXt", b"first"), &passes[8..]].concat();
    assert!(images::png_cost(&noted) > 1200 * 1800 * 8);
    // Rows that rise by the same steps pack to little in a PNG, and to much without its filters.
    let steps = (0..3_996).scan(7_u32, |last, _| {
        *last = last.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        Some((*last >> 24) as u8)
    });
    let steps: Vec<u8> = steps.collect();
    let steep: Vec<u8> = (0..1_000_u32)
        .flat_map(|row| [&[1][..], &[row as u8; 4], &steps].concat())
        .collect();
    let file = png_of(
        [1_000, 1_000],
        [8, 6, 0],
        &[&chunk(b"IDAT", &packed(&steep))],
    );
    assert_eq!(png_read(&file).err(), Some(Missed::Unread));
}

const SCAN: [u8; 15] = [0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0, 1, 2, 3, 0xff, 0xd9];

#[test]
fn a_jpeg_goes_on_a_sheet_as_it_is() {
    let jpeg = |inks: u8| {
        let start = [0xff, 0xd8, 0xff, 0xe0, 0, 4, 1, 2, 0xff, 0xc0, 0, 11, 8];
        [&start[..], &[0, 6, 0, 4, inks, 1, 17, 0], &SCAN].concat()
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
    let is_damaged = |file: &[u8]| {
        assert_eq!(images::jpeg(file).err(), Some(Missed::Damaged), "{file:?}");
    };
    is_damaged(&jpeg(2));
    // A reader looks no further than the frame, so one without its end would print the top of a label.
    let whole = jpeg(3);
    for cut in 0..whole.len() {
        is_damaged(&whole[..cut]);
    }
    // No height, another depth, more points than any label, no frame, and a frame too short to be one.
    let changes: [(usize, &[u8]); 6] = [
        (13, &[0, 0]),
        (12, &[12]),
        (13, &[0xff, 0xff, 0xff, 0xff]),
        (9, &[0xc4]),
        (9, &[0x01]),
        (10, &[0, 7]),
    ];
    for (at, said) in changes {
        let mut file = whole.clone();
        file[at..at + said.len()].copy_from_slice(said);
        is_damaged(&file);
    }
    let sheet = sheet_of(Size::Parcel, &[&whole]).unwrap();
    assert_eq!(drawn(&sheet)[0].1, "q 288 0 0 432 0 0 cm /L Do Q");
}
