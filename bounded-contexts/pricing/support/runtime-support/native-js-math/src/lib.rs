//! `Math.exp`, `Math.log` and `**` to the last bit as Node 24 answers them.
//! Rust's own `exp`, `ln` and `powf` come from the C library a binary links, and
//! glibc's and musl's differ from Node's in the last bit of some answers, which
//! is enough to move a price by a cent and every id that hashes one.
//!
//! `Math.sqrt`, `Math.LN2` and the four operations are exact in both languages.

mod exp;
mod log;
mod pow;
mod tables;

pub use exp::exp;
pub use log::log;
pub use pow::pow;

#[cfg(test)]
mod tests {
    use super::*;

    /// Answers of Node 24.22.1 on x86-64 Linux. The C libraries Rust links give
    /// others for the first of each.
    #[test]
    fn answers_are_nodes_to_the_last_bit() {
        for (x, bits) in [
            (-249.30256783687588, 0x2974_2560_6d47_c978),
            (-35.490760437880844, 0x3cbb_cff8_ea85_b926),
            (-199.36086633801324, 0x2df4_dda3_9b33_1f5c),
            (-0.038434275764131505, 0x3fee_cb1e_c6c1_3168),
            (0.0, 0x3ff0_0000_0000_0000),
            (-0.15, 0x3feb_8aeb_7444_dce0),
            (1.0, 0x4005_bf0a_8b14_5769),
            (-745.1, 0x0000_0000_0000_0001),
            (709.7, 0x7fed_75ae_7a50_ee14),
            (-746.0, 0x0000_0000_0000_0000),
        ] {
            assert_eq!(exp(x).to_bits(), bits, "exp {x}");
        }
        for (x, bits) in [
            (6.173922039901608, 0x3ffd_2016_db94_c15e),
            (2.4709770822301196, 0x3fec_f298_5480_57bc),
            (1.7727762043624256, 0x3fe2_524d_a7ea_1a5e),
            (1.0, 0x0000_0000_0000_0000),
            (0.9999999, 0xbe7a_d7f2_b104_9b9f),
            (0.7, 0xbfd6_d3c3_24e1_3f50),
            (12.34, 0x4004_1a4f_0369_f2d2),
            (5000.0, 0x4021_08cd_8bc5_b177),
            (5e-324, 0xc087_4385_446d_71c3),
            (f64::MAX, 0x4086_2e42_fefa_39ef_u64),
            (0.0, f64::NEG_INFINITY.to_bits()),
            (f64::INFINITY, f64::INFINITY.to_bits()),
        ] {
            assert_eq!(log(x).to_bits(), bits, "log {x}");
        }
        assert!(log(-1.0).is_nan() && log(f64::NAN).is_nan());
        for (x, y, bits) in [
            (
                2475.812167330488,
                0.21739130434782608,
                0x4015_de68_ddc6_aced_u64,
            ),
            (42.11942016759865, 0.5079365079365079, 0x401a_bdf3_c6f0_8b69),
            (0.5, 0.0904607041977522, 0x3fee_0e1c_eb2a_f0a5),
            (37.23725262683901, 0.9682539682539683, 0x4040_9947_8b56_4669),
            (0.5, 0.0, 0x3ff0_0000_0000_0000),
            (0.5, 4.285714285714286, 0x3faa_402f_eeb9_c533),
            (0.5, 1100.0, 0x0000_0000_0000_0000),
            (3650.0, 0.4782608695652174, 0x4049_4629_d87d_3bdd),
            (4.0, 0.5, 0x4000_0000_0000_0000),
        ] {
            assert_eq!(pow(x, y).to_bits(), bits, "{x} ** {y}");
        }
    }
}
