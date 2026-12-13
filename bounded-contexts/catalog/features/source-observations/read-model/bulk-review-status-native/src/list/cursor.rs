use super::InvalidList;

const BASE64URL: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

pub(super) fn encode(time: &str, id: &str) -> String {
    let bytes = serde_json::to_vec(&[time, id]).expect("string tuple is serializable");
    let mut encoded = String::with_capacity((bytes.len() * 8).div_ceil(6));
    let (mut accumulator, mut bits) = (0u16, 0);
    for byte in bytes {
        accumulator = (accumulator << 8) | u16::from(byte);
        bits += 8;
        while bits >= 6 {
            bits -= 6;
            encoded.push(BASE64URL[(accumulator >> bits & 63) as usize] as char);
        }
    }
    if bits != 0 {
        encoded.push(BASE64URL[(accumulator << (6 - bits) & 63) as usize] as char);
    }
    encoded
}

pub(super) fn decode(text: &str) -> Result<[String; 2], InvalidList> {
    // Buffer.from accepts both alphabets, discards other bytes, and stops on
    // padding. Its two-byte string path decodes only the low byte of each unit.
    let (mut accumulator, mut bits) = (0u16, 0);
    let mut bytes = Vec::new();
    for unit in text.encode_utf16() {
        let sextet = match unit as u8 {
            b'A'..=b'Z' => unit as u8 - b'A',
            b'a'..=b'z' => unit as u8 - b'a' + 26,
            b'0'..=b'9' => unit as u8 - b'0' + 52,
            b'-' | b'+' => 62,
            b'_' | b'/' => 63,
            b'=' => break,
            _ => continue,
        };
        accumulator = (accumulator << 6) | u16::from(sextet);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            bytes.push((accumulator >> bits) as u8);
        }
    }
    let json = String::from_utf8_lossy(&bytes);
    let tuple: [String; 2] = serde_json::from_str(&json)
        .or_else(|_| serde_json::from_slice(&replace_lone_surrogates(json.as_bytes())))
        .map_err(|_| InvalidList::Cursor)?;
    let [time, id] = &tuple;
    let shape = b"0000-00-00T00:00:00.000000Z";
    if id.is_empty()
        || time.len() != shape.len()
        || !time.bytes().zip(shape).all(|(actual, expected)| {
            if *expected == b'0' {
                actual.is_ascii_digit()
            } else {
                actual == *expected
            }
        })
    {
        return Err(InvalidList::Cursor);
    }
    Ok(tuple)
}

fn replace_lone_surrogates(input: &[u8]) -> Vec<u8> {
    // JSON.parse can retain unpaired UTF-16 escapes; the incumbent driver
    // replaces those with U+FFFD when writing the text ID to PostgreSQL.
    fn code(input: &[u8]) -> Option<u16> {
        let digits = input.get(..6)?.strip_prefix(b"\\u")?;
        u16::from_str_radix(std::str::from_utf8(digits).ok()?, 16).ok()
    }
    let mut output = Vec::with_capacity(input.len());
    let mut quoted = false;
    let mut pos = 0;
    while pos < input.len() {
        let rest = &input[pos..];
        match rest {
            [b'\\', _, ..] if quoted => match code(rest) {
                Some(0xd800..=0xdbff) if matches!(code(&rest[6..]), Some(0xdc00..=0xdfff)) => {
                    output.extend_from_slice(&rest[..12]);
                    pos += 12;
                }
                Some(0xd800..=0xdfff) => {
                    output.extend_from_slice(b"\\uFFFD");
                    pos += 6;
                }
                _ => {
                    output.extend_from_slice(&rest[..2]);
                    pos += 2;
                }
            },
            [byte, ..] => {
                if *byte == b'"' {
                    quoted = !quoted;
                }
                output.push(*byte);
                pos += 1;
            }
            [] => unreachable!(),
        }
    }
    output
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retains_the_exact_boundary_digits_and_id_across_encoding() {
        let time = "2026-12-01T04:04:02.987654Z";
        let id = "  存在\r\n\" +/=' 🐉";
        let plain = encode(time, id);
        let decorated = format!("! {}===ignored", plain.replace('-', "+").replace('_', "/"));
        assert_eq!(decode(&decorated), Ok([time.to_owned(), id.to_owned()]));
        assert_eq!(
            decode(&encode("2026-12-01T04:04:02.987Z", id)),
            Err(InvalidList::Cursor)
        );
    }

    #[test]
    fn normalizes_lone_surrogates_only_inside_strings_on_the_sql_boundary() {
        assert_eq!(
            replace_lone_surrogates(br#"["a\ud800\\ud800\ud83d\udc09","b\udc00"]"#),
            br#"["a\uFFFD\\ud800\ud83d\udc09","b\uFFFD"]"#,
        );
    }
}
