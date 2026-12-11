use crate::fingerprint::Fields;
use serde_json::{from_str, value::RawValue};

pub(crate) fn shape(fields: &Fields<'_>, required: &[&str], optional: &[&str]) -> bool {
    required.iter().all(|key| fields.contains_key(*key))
        && fields
            .keys()
            .all(|key| required.contains(&key.as_str()) || optional.contains(&key.as_str()))
}

pub(crate) fn string(raw: &RawValue) -> Option<String> {
    from_str(raw.get()).ok()
}

pub(crate) fn nonempty(raw: &RawValue) -> bool {
    string(raw).is_some_and(|value| !value.is_empty())
}

pub(crate) fn one_of(raw: &RawValue, allowed: &[&str]) -> bool {
    string(raw).is_some_and(|value| allowed.contains(&value.as_str()))
}

pub(crate) fn hex64(raw: &RawValue) -> bool {
    string(raw).is_some_and(|value| {
        value.len() == 64
            && value
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

fn integer(raw: &RawValue, min: u32, max: u32) -> bool {
    raw.get().parse::<f64>().is_ok_and(|value| {
        value.fract() == 0.0 && value >= f64::from(min) && value <= f64::from(max)
    })
}

fn boolean(raw: &RawValue) -> bool {
    matches!(raw.get(), "true" | "false")
}

fn uuid(raw: &RawValue) -> bool {
    string(raw).is_some_and(|value| valid_uuid(&value))
}

pub(crate) fn valid_uuid(value: &str) -> bool {
    if matches!(
        value,
        "00000000-0000-0000-0000-000000000000" | "ffffffff-ffff-ffff-ffff-ffffffffffff"
    ) {
        return true;
    }
    let bytes = value.as_bytes();
    bytes.len() == 36
        && (b'1'..=b'8').contains(&bytes[14])
        && matches!(bytes[19], b'8' | b'9' | b'a' | b'b' | b'A' | b'B')
        && bytes.iter().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                *byte == b'-'
            } else {
                byte.is_ascii_hexdigit()
            }
        })
}

fn number(bytes: &[u8]) -> Option<u32> {
    bytes.iter().try_fold(0, |sum, &digit| {
        digit
            .is_ascii_digit()
            .then(|| sum * 10 + u32::from(digit - b'0'))
    })
}

const fn year_days(year: i64) -> i64 {
    365 * year + (year + 3) / 4 - (year + 99) / 100 + (year + 399) / 400
}

fn month_lengths(year: i64) -> [i64; 12] {
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    [
        31,
        if leap { 29 } else { 28 },
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ]
}

pub(crate) fn instant_millis(value: &str) -> Option<i64> {
    let raw = value.as_bytes();
    let [
        y0,
        y1,
        y2,
        y3,
        b'-',
        m0,
        m1,
        b'-',
        d0,
        d1,
        b'T',
        h0,
        h1,
        b':',
        n0,
        n1,
        b':',
        s0,
        s1,
        rest @ ..,
    ] = raw
    else {
        return None;
    };
    let year = i64::from(number(&[*y0, *y1, *y2, *y3])?);
    let month = usize::try_from(number(&[*m0, *m1])?).ok()?;
    let month_lengths = month_lengths(year);
    let month_index = month.checked_sub(1)?;
    let day = number(&[*d0, *d1])?;
    let hour = number(&[*h0, *h1])?;
    let minute = number(&[*n0, *n1])?;
    let second = number(&[*s0, *s1])?;
    if !(1..=*month_lengths.get(month_index)?).contains(&i64::from(day))
        || hour > 23
        || minute > 59
        || second > 59
    {
        return None;
    }
    let (zone, millis) = if let [b'.', frac @ ..] = rest {
        let digits = frac.iter().take_while(|ch| ch.is_ascii_digit()).count();
        if digits == 0 {
            return None;
        }
        // Date.parse truncates sub-millisecond precision rather than rounding it.
        let keep = digits.min(3);
        (
            &frac[digits..],
            number(&frac[..keep])? * [100, 10, 1][keep - 1],
        )
    } else {
        (rest, 0)
    };
    let offset_minutes = match zone {
        [b'Z'] => 0,
        [sign @ (b'+' | b'-'), h0, h1, b':', m0, m1] => {
            let hour = number(&[*h0, *h1])?;
            let minute = number(&[*m0, *m1])?;
            if hour > 23 || minute > 59 {
                return None;
            }
            let magnitude = i64::from(hour * 60 + minute);
            if *sign == b'+' { magnitude } else { -magnitude }
        }
        _ => return None,
    };
    let month_days: i64 = month_lengths[..month_index].iter().sum();
    let days = year_days(year) - year_days(1970) + month_days + i64::from(day) - 1;
    Some(
        (days * 86400 + i64::from(hour * 3600 + minute * 60 + second) - offset_minutes * 60) * 1000
            + i64::from(millis),
    )
}

/// Date.toISOString UTC form within the four-digit year retained schema.
pub(crate) fn utc_millis_iso(value: i64) -> Option<String> {
    const DAY_MS: i64 = 86_400_000;
    let days = value.div_euclid(DAY_MS) + year_days(1970);
    if !(0..year_days(10_000)).contains(&days) {
        return None;
    }
    let (mut year, mut upper) = (0, 10_000);
    while upper - year > 1 {
        let middle = (year + upper) / 2;
        if year_days(middle) <= days {
            year = middle;
        } else {
            upper = middle;
        }
    }
    let mut day = days - year_days(year);
    for (month, length) in month_lengths(year).into_iter().enumerate() {
        if day < length {
            let time = value.rem_euclid(DAY_MS);
            return Some(format!(
                "{year:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
                month + 1,
                day + 1,
                time / 3_600_000,
                time / 60_000 % 60,
                time / 1000 % 60,
                time % 1000
            ));
        }
        day -= length;
    }
    None
}

pub(crate) fn instant(raw: &RawValue) -> bool {
    string(raw).is_some_and(|value| instant_millis(&value).is_some())
}

pub(crate) fn count_query(raw: &RawValue) -> bool {
    const TEXT: [&str; 7] = [
        "environment",
        "accountRevision",
        "profileKey",
        "profileVersion",
        "unitKey",
        "languageCode",
        "parentValue",
    ];
    const REQUIRED: [&str; 11] = [
        "environment",
        "accountRevision",
        "profileKey",
        "profileVersion",
        "unitKey",
        "languageCode",
        "parentValue",
        "providerKey",
        "productDomain",
        "kind",
        "requestFingerprint",
    ];
    from_str::<Fields<'_>>(raw.get()).is_ok_and(|fields| {
        shape(&fields, &REQUIRED, &[])
            && TEXT.iter().all(|key| nonempty(fields[*key]))
            && one_of(fields["providerKey"], &["scrydex"])
            && one_of(fields["productDomain"], &["one-piece", "lorcana"])
            && one_of(fields["kind"], &["cards", "sealed"])
            && hex64(fields["requestFingerprint"])
    })
}

fn source_fields(fields: &Fields<'_>) -> bool {
    shape(
        fields,
        &[
            "query",
            "validationKind",
            "sourceId",
            "totalCount",
            "pageSize",
            "observedAt",
            "expiresAt",
        ],
        &["returnedPage", "returnedItemCount"],
    ) && count_query(fields["query"])
        && one_of(
            fields["validationKind"],
            &["page-1-count", "complete-cache"],
        )
        && nonempty(fields["sourceId"])
        && integer(fields["totalCount"], 0, i32::MAX as u32)
        && integer(fields["pageSize"], 1, i32::MAX as u32)
        && instant(fields["observedAt"])
        && instant(fields["expiresAt"])
        && fields.get("returnedPage").is_none_or(|v| integer(v, 1, 1))
        && fields
            .get("returnedItemCount")
            .is_none_or(|v| integer(v, 0, i32::MAX as u32))
}

fn source(raw: &RawValue) -> bool {
    from_str::<Fields<'_>>(raw.get()).is_ok_and(|fields| source_fields(&fields))
}

pub(crate) fn complete_evidence(raw: &RawValue) -> Option<(&RawValue, Fields<'_>)> {
    let result: Fields<'_> = from_str(raw.get()).ok()?;
    if !shape(&result, &["outcome", "evidence"], &[]) || !one_of(result["outcome"], &["complete"]) {
        return None;
    }
    let evidence = result["evidence"];
    let fields: Fields<'_> = from_str(evidence.get()).ok()?;
    if !source_fields(&fields) || !one_of(fields["validationKind"], &["page-1-count"]) {
        return None;
    }
    fields.get("returnedPage")?;
    let returned = fields.get("returnedItemCount")?.get().parse::<f64>().ok()?;
    let total = fields["totalCount"].get().parse::<f64>().ok()?;
    let page_size = fields["pageSize"].get().parse::<f64>().ok()?;
    (returned == total.min(page_size)).then_some((evidence, fields))
}

pub(crate) fn target(raw: &RawValue) -> bool {
    from_str::<Fields<'_>>(raw.get()).is_ok_and(|fields| {
        shape(
            &fields,
            &["scopeRecordId", "query", "source", "blocked"],
            &[],
        ) && nonempty(fields["scopeRecordId"])
            && count_query(fields["query"])
            && (fields["source"].get() == "null" || source(fields["source"]))
            && boolean(fields["blocked"])
    })
}

fn authority(raw: &RawValue) -> bool {
    from_str::<Fields<'_>>(raw.get()).is_ok_and(|fields| {
        shape(&fields, &["fingerprint", "headroom", "allowed"], &[])
            && nonempty(fields["fingerprint"])
            && (fields["headroom"].get() == "null"
                || integer(fields["headroom"], 0, i32::MAX as u32))
            && boolean(fields["allowed"])
    })
}

pub(crate) fn quote(fields: &Fields<'_>) -> bool {
    shape(
        fields,
        &[
            "quoteId",
            "fingerprint",
            "membershipFingerprint",
            "selection",
            "authority",
            "targets",
            "plannedCredits",
            "cap",
            "expiresAt",
            "state",
        ],
        &[],
    ) && uuid(fields["quoteId"])
        && hex64(fields["fingerprint"])
        && nonempty(fields["membershipFingerprint"])
        && authority(fields["authority"])
        && from_str::<Vec<&RawValue>>(fields["targets"].get())
            .is_ok_and(|targets| targets.len() <= 10_000 && targets.into_iter().all(target))
        && integer(fields["plannedCredits"], 0, 10_000)
        && integer(fields["cap"], 0, 10_000)
        && instant(fields["expiresAt"])
        && one_of(
            fields["state"],
            &[
                "quoted",
                "approved",
                "acquiring",
                "complete",
                "failed",
                "uncertain",
            ],
        )
}
