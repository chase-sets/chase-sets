use bytes::BytesMut;
use chase_sets_discovery_search_paging::Binding;
use chase_sets_discovery_search_postgres_parameters::{BindError, bind_parameters};
use postgres_types::{Format, FromSql, IsNull, Kind, ToSql, Type};

fn halfvec(oid: u32) -> Type {
    Type::new("halfvec".into(), oid, Kind::Simple, "public".into())
}

#[test]
fn scalar_text_retains_decimal_scale_timestamp_jsonb_and_vector_spelling() {
    let vector = halfvec(50_001);
    let cases = [
        (Binding::Text("ë".into()), Type::TEXT, "ë"),
        (
            Binding::Numeric("90071992547409.9100".into()),
            Type::NUMERIC,
            "90071992547409.9100",
        ),
        (
            Binding::TimestampTz("2026-05-04T04:00:01.234567+05:30".into()),
            Type::TIMESTAMPTZ,
            "2026-05-04T04:00:01.234567+05:30",
        ),
        (
            Binding::Jsonb(r#"["a", "b"]"#.into()),
            Type::JSONB,
            r#"["a", "b"]"#,
        ),
        (
            Binding::Halfvec("[0,1,-2.5]".into()),
            vector.clone(),
            "[0,1,-2.5]",
        ),
        (Binding::Float4(0.125), Type::FLOAT4, "0.125"),
        (Binding::Float8(-0.0), Type::FLOAT8, "0"),
    ];
    for (binding, ty, expected) in cases {
        let bindings = [binding];
        let types = [ty.clone()];
        let params = bind_parameters(&bindings, &types, Some(&vector)).unwrap();
        let mut out = BytesMut::new();
        assert!(matches!(params[0].encode_format(&ty), Format::Text));
        assert!(matches!(
            params[0].to_sql_checked(&ty, &mut out).unwrap(),
            IsNull::No
        ));
        assert_eq!(&out[..], expected.as_bytes());
    }
}

#[test]
fn native_binary_encoders_preserve_integer_width_and_array_items() {
    let values = vec!["a,b".into(), "NULL".into(), "a\"b".into(), String::new()];
    let bindings = [
        Binding::TextArray(values.clone()),
        Binding::Integer(-1),
        Binding::Bigint(i64::MAX),
    ];
    let types = [Type::TEXT_ARRAY, Type::INT4, Type::INT8];
    let params = bind_parameters(&bindings, &types, None).unwrap();
    let encoded = params
        .iter()
        .zip(&types)
        .map(|(param, ty)| {
            let mut out = BytesMut::new();
            assert!(matches!(param.encode_format(ty), Format::Binary));
            assert!(matches!(
                param.to_sql_checked(ty, &mut out).unwrap(),
                IsNull::No
            ));
            out
        })
        .collect::<Vec<_>>();
    assert_eq!(
        Vec::<String>::from_sql(&types[0], &encoded[0]).unwrap(),
        values
    );
    assert_eq!(i32::from_sql(&types[1], &encoded[1]).unwrap(), -1);
    assert_eq!(i64::from_sql(&types[2], &encoded[2]).unwrap(), i64::MAX);
}

#[test]
fn refuses_an_incomplete_or_retyped_preparation_before_yielding_any_parameter() {
    let values = [
        Binding::Text("private string".into()),
        Binding::Numeric("1.50".into()),
    ];
    assert_eq!(
        bind_parameters(&values, &[Type::TEXT], None).unwrap_err(),
        BindError::Arity
    );
    assert_eq!(
        bind_parameters(&values, &[Type::TEXT, Type::TEXT], None).unwrap_err(),
        BindError::Type { index: 2 }
    );
    let types = [Type::TEXT, Type::NUMERIC];
    let params = bind_parameters(&values, &types, None).unwrap();
    let mut out = BytesMut::new();
    let Err(err) = params[1].to_sql_checked(&Type::TEXT, &mut out) else {
        panic!("a NUMERIC binding cannot be encoded for a TEXT parameter");
    };
    assert!(out.is_empty());
    assert!(!format!("{params:?} {err:?}").contains("private string"));
}

#[test]
fn refuses_unknown_extension_oid_and_values_the_wire_cannot_represent() {
    let values = [Binding::Halfvec("[1]".into())];
    let types = [halfvec(50_001)];
    assert_eq!(
        bind_parameters(&values, &types, None).unwrap_err(),
        BindError::Type { index: 1 }
    );
    assert_eq!(
        bind_parameters(&values, &types, Some(&halfvec(50_002))).unwrap_err(),
        BindError::Type { index: 1 }
    );
    for (invalid, ty) in [
        (Binding::Float8(f64::INFINITY), Type::FLOAT8),
        (Binding::Text("a\0b".into()), Type::TEXT),
        (Binding::TextArray(vec!["a\0b".into()]), Type::TEXT_ARRAY),
    ] {
        assert_eq!(
            bind_parameters(&[invalid], &[ty], None).unwrap_err(),
            BindError::Value { index: 1 }
        );
    }
}
