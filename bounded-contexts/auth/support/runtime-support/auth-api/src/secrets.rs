//! What a person proves who they are with, and what is handed to them for it: `createAuthSecretAdapters`
//! of `support/auth-support/adapters.ts`.
//!
//! None of it may be in a failure or a log.

use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use chase_sets_api_mounts::Failed;
use scrypt::Params;
use sha2::{Digest, Sha256};
use std::{fmt::Write as _, sync::Arc, time::Duration};
use subtle::ConstantTimeEq;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

/// `PASSWORD_SCRYPT_COST` and what goes with it.
const COST: Cost = Cost {
    n: 1 << 15,
    r: 8,
    p: 1,
};
const KEY_BYTES: usize = 64;
const SALT_BYTES: usize = 16;
/// `N * r` of [`COST`], which takes 32 MiB. This host has room for one such at a time and for none larger.
const MOST_ROOM: u64 = COST.n * COST.r;
/// How long a password waits for its turn.
const PATIENCE: Duration = Duration::from_secs(5);

/// `issueOpaqueToken`: nobody can guess one.
///
/// # Panics
/// When the system has no source of randomness.
pub fn opaque(prefix: &str) -> String {
    format!("{prefix}_{}", hex(&random::<18>()))
}

/// `issueChallenge`: what a passkey is asked to sign. It is no secret, but nobody can know it before.
pub fn challenge() -> String {
    URL_SAFE_NO_PAD.encode(random::<24>())
}

/// `createPhoneCode`: six digits, the first of which is no zero, each number as likely as any other.
pub fn code() -> String {
    const CODES: u32 = 900_000;
    loop {
        let random = u32::from_le_bytes(random());
        if random < u32::MAX - u32::MAX % CODES {
            return (100_000 + random % CODES).to_string();
        }
    }
}

/// `hashSecret`, for what [`opaque`] made alone. This is what the tables keep of it.
pub fn hashed(secret: &str) -> String {
    hex(&Sha256::digest(secret))
}

/// `verifyPlatformInternalAuthSecret`: how long it takes tells nothing of what is ours.
pub fn is_same(sent: &str, ours: &str) -> bool {
    let [sent, ours] = [sent, ours].map(Sha256::digest);
    sent.as_slice().ct_eq(ours.as_slice()).into()
}

fn random<const BYTES: usize>() -> [u8; BYTES] {
    let mut random = [0; BYTES];
    getrandom::fill(&mut random).expect("a source of randomness");
    random
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().fold(String::new(), |mut hex, byte| {
        let _ = write!(hex, "{byte:02x}");
        hex
    })
}

/// How a password compares with what is stored of it.
#[derive(Debug, PartialEq)]
pub enum Compared {
    Wrong,
    /// With what to store instead, where it was hashed in an older way.
    Right(Option<String>),
}

/// Has passwords compared one after the other, because each takes [`MOST_ROOM`].
pub struct Passwords(Arc<Semaphore>);

/// The one that may compare a password now, until it is dropped.
pub struct Turn {
    _until_dropped: OwnedSemaphorePermit,
}

impl Passwords {
    pub fn new() -> Self {
        Self(Arc::new(Semaphore::new(1)))
    }

    /// In the order in which they are asked for. None when it did not come in time.
    pub async fn turn(&self) -> Result<Option<Turn>, Failed> {
        let turn = tokio::time::timeout(PATIENCE, self.0.clone().acquire_owned()).await;
        let turn = turn.ok().transpose();
        let turn = turn.map_err(|_| Failed("no more passwords are compared".into()))?;
        Ok(turn.map(|turn| Turn {
            _until_dropped: turn,
        }))
    }
}

impl Turn {
    /// `verifyPassword`. Without a stored password, or with one nobody can read, it takes as long and is wrong.
    pub async fn compare(
        self,
        password: String,
        stored: Option<String>,
    ) -> Result<(Compared, Self), Failed> {
        // Who does not wait for it any longer cannot stop it, so the turn goes with the work.
        let compared = tokio::task::spawn_blocking(move || {
            let compared = compare(password.as_bytes(), stored.as_deref())?;
            Ok((compared, self))
        });
        let compared = compared.await;
        compared.map_err(|_| Failed("a password could not be compared".into()))?
    }
}

impl Turn {
    /// `hashPassword`. It ends the turn.
    pub async fn hash(self, password: String) -> Result<String, Failed> {
        let hashed = tokio::task::spawn_blocking(move || {
            let hashed = hash(password.as_bytes());
            drop(self);
            hashed
        });
        let hashed = hashed.await;
        hashed.map_err(|_| Failed("a password could not be hashed".into()))?
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct Cost {
    n: u64,
    r: u64,
    p: u64,
}

/// A stored password: `scrypt$N=32768,r=8,p=1$salt$hash`.
struct Hashed {
    cost: Cost,
    salt: Vec<u8>,
    hash: Vec<u8>,
}

fn compare(password: &[u8], stored: Option<&str>) -> Result<Compared, Failed> {
    if let Some(stored) = stored.filter(|stored| is_digest(stored)) {
        let digest = hex(&Sha256::digest(password));
        if bool::from(digest.as_bytes().ct_eq(stored.as_bytes())) {
            return Ok(Compared::Right(Some(hash(password)?)));
        }
    }
    let readable = stored.and_then(Hashed::read);
    let is_readable = readable.is_some();
    let stored = readable.unwrap_or_else(|| Hashed {
        cost: COST,
        salt: vec![0; SALT_BYTES],
        hash: vec![0; KEY_BYTES],
    });
    let derived = derive(password, &stored.salt, stored.hash.len(), stored.cost)?;
    let is_same = bool::from(derived.ct_eq(&stored.hash));
    if !(is_readable && is_same) {
        // `payRemainingCost`: what is stored at a lower cost took less time. The rest of the time is spent here, so
        // that the answer does not come sooner than for somebody nobody knows.
        for n in remaining(stored.cost) {
            derive(password, &stored.salt, KEY_BYTES, Cost { n, ..COST })?;
        }
        return Ok(Compared::Wrong);
    }
    let is_current = stored.cost == COST && stored.hash.len() == KEY_BYTES;
    let better = (!is_current).then(|| hash(password)).transpose()?;
    Ok(Compared::Right(better))
}

/// The costs that add up to what [`COST`] takes more than `paid`, the largest first.
fn remaining(paid: Cost) -> Vec<u64> {
    let paid = paid.n * paid.r * paid.p / (COST.r * COST.p);
    let left = COST.n.saturating_sub(paid);
    let powers = (1..=COST.n.ilog2()).rev().map(|power| 1 << power);
    powers.filter(|power| left & power != 0).collect()
}

/// `hashPassword`
fn hash(password: &[u8]) -> Result<String, Failed> {
    let salt = random::<SALT_BYTES>();
    let derived = derive(password, &salt, KEY_BYTES, COST)?;
    let Cost { n, r, p } = COST;
    let [salt, derived] = [&salt[..], &derived].map(|bytes| STANDARD.encode(bytes));
    Ok(format!("scrypt$N={n},r={r},p={p}${salt}${derived}"))
}

fn derive(password: &[u8], salt: &[u8], length: usize, cost: Cost) -> Result<Vec<u8>, Failed> {
    let unfit = || Failed("a password is stored at a cost this host does not take".into());
    if cost.n * cost.r > MOST_ROOM {
        return Err(unfit());
    }
    let [r, p] = [cost.r, cost.p].map(u32::try_from);
    let (Ok(r), Ok(p)) = (r, p) else {
        return Err(unfit());
    };
    let params = Params::new(cost.n.ilog2() as u8, r, p).map_err(|_| unfit())?;
    let mut derived = vec![0; length];
    scrypt::scrypt(password, salt, &params, &mut derived).map_err(|_| unfit())?;
    Ok(derived)
}

/// `isSha256HexDigest`: how passwords were stored before they had a salt.
fn is_digest(stored: &str) -> bool {
    stored.len() == 64
        && stored
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

impl Hashed {
    /// `parseScryptPhc`
    fn read(stored: &str) -> Option<Self> {
        let parts: Vec<&str> = stored.split('$').collect();
        let ["scrypt", cost, salt, hash] = parts[..] else {
            return None;
        };
        let costs: Vec<&str> = cost.split(',').collect();
        let [n, r, p] = costs[..] else {
            return None;
        };
        let cost = Cost {
            n: number(n, "N=")?,
            r: number(r, "r=")?,
            p: number(p, "p=")?,
        };
        let bytes = |text: &str| STANDARD.decode(text).ok().filter(|bytes| !bytes.is_empty());
        Some(Self {
            cost: cost.can_be()?,
            salt: bytes(salt)?,
            hash: bytes(hash)?,
        })
    }
}

fn number(text: &str, name: &str) -> Option<u64> {
    let digits = text.strip_prefix(name)?;
    let is_plain = !digits.starts_with('0') && digits.bytes().all(|byte| byte.is_ascii_digit());
    digits.parse().ok().filter(|_| is_plain)
}

impl Cost {
    fn can_be(self) -> Option<Self> {
        let Self { n, r, p } = self;
        let can_be = n > 1
            && n <= 1 << 31
            && n.is_power_of_two()
            && u64::from(n.ilog2()) < r.saturating_mul(16)
            && r.checked_mul(p).is_some_and(|rp| rp < 1 << 30)
            && u128::from(n) * u128::from(r * p) * 256 + (1 << 20) < 1 << 53;
        can_be.then_some(self)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Made by the TypeScript with a salt of `0123456789abcdef`.
    const OLDER: &str = "scrypt$N=16,r=8,p=1$MDEyMzQ1Njc4OWFiY2RlZg==$";

    fn older(length: usize) -> String {
        let cost = Cost { n: 16, r: 8, p: 1 };
        let derived = derive(b"correct horse", b"0123456789abcdef", length, cost).unwrap();
        format!("{OLDER}{}", STANDARD.encode(derived))
    }

    #[test]
    fn a_hash_is_the_one_everybody_makes() {
        // RFC 7914, section 12.
        let cost = Cost {
            n: 1024,
            r: 8,
            p: 16,
        };
        let derived = derive(b"password", b"NaCl", 64, cost).unwrap();
        assert!(hex(&derived).starts_with("fdbabe1c9d3472007856e7190d01e9fe7c6ad7cbc8237830e773"));
    }

    #[test]
    fn a_password_is_compared_with_what_is_stored() {
        let current = hash(b"correct horse").unwrap();
        assert!(current.starts_with("scrypt$N=32768,r=8,p=1$"));
        let compared =
            |password: &str, stored: Option<&str>| compare(password.as_bytes(), stored).unwrap();
        assert_eq!(
            compared("correct horse", Some(&current)),
            Compared::Right(None)
        );
        assert_eq!(compared("correct horse ", Some(&current)), Compared::Wrong);
        for stored in [None, Some(""), Some("correct horse"), Some("scrypt$")] {
            assert_eq!(compared("correct horse", stored), Compared::Wrong);
        }
        // What stands in for a password that is not there lets nobody in.
        let nothing = format!(
            "scrypt$N=32768,r=8,p=1${}${}",
            STANDARD.encode([0; SALT_BYTES]),
            STANDARD.encode([0; KEY_BYTES])
        );
        assert_eq!(compared("", Some(&nothing)), Compared::Wrong);
        assert_eq!(compared("", None), Compared::Wrong);
    }

    #[test]
    fn a_password_that_was_hashed_in_an_older_way_is_hashed_anew() {
        let digest = hashed("correct horse");
        for stored in [digest.as_str(), &older(64), &older(32)] {
            assert_eq!(compare(b"wrong horse", Some(stored)), Ok(Compared::Wrong));
            let Ok(Compared::Right(Some(better))) = compare(b"correct horse", Some(stored)) else {
                panic!("it is not hashed anew");
            };
            assert_eq!(
                compare(b"correct horse", Some(&better)),
                Ok(Compared::Right(None))
            );
        }
        let upper = digest.to_uppercase();
        assert_eq!(compare(b"correct horse", Some(&upper)), Ok(Compared::Wrong));
    }

    #[test]
    fn a_wrong_password_costs_as_much_however_it_is_stored() {
        let of = |n, r, p| remaining(Cost { n, r, p });
        assert_eq!(of(1 << 15, 8, 1), [0; 0]);
        assert_eq!(of(1 << 14, 8, 2), [0; 0]);
        assert_eq!(of(1 << 14, 16, 4), [0; 0]);
        assert_eq!(of(1 << 14, 8, 1), [1 << 14]);
        assert_eq!(of(1 << 14, 4, 1), [1 << 14, 1 << 13]);
        let whole = of(1 << 10, 8, 1).iter().sum::<u64>() + (1 << 10);
        assert_eq!(whole, COST.n);
    }

    #[test]
    fn a_hash_nobody_can_read_is_none() {
        let hash = "MDEyMzQ1Njc4OWFiY2RlZg==";
        let of = |cost: &str| Hashed::read(&format!("scrypt${cost}${hash}${hash}"));
        assert_eq!(of("N=16,r=8,p=1").unwrap().cost, Cost { n: 16, r: 8, p: 1 });
        assert!(of("N=2147483648,r=8,p=1").is_some());
        for refused in [
            "N=0,r=8,p=1",
            "N=1,r=8,p=1",
            "N=17,r=8,p=1",
            "N=016,r=8,p=1",
            "N=+16,r=8,p=1",
            "N=16,r=0,p=1",
            "N=16,r=8,p=",
            "N=16,r=8",
            "N=16,r=8,p=1,x=1",
            "r=8,N=16,p=1",
            " N=16,r=8,p=1",
            "N=65536,r=1,p=1",
            "N=4294967296,r=8,p=1",
            "N=16,r=1073741824,p=1",
            "N=16,r=32768,p=32768",
            "N=2147483648,r=16384,p=1",
            "N=99999999999999999999,r=8,p=1",
        ] {
            assert!(of(refused).is_none(), "{refused}");
        }
        for (salt, derived) in [
            ("", hash),
            (hash, ""),
            ("MDE", hash),
            (hash, "MDF="),
            ("*", hash),
        ] {
            let stored = format!("scrypt$N=16,r=8,p=1${salt}${derived}");
            assert!(Hashed::read(&stored).is_none(), "{stored}");
        }
        // One that takes more room than this host has is a failure, not a wrong password.
        let large = format!("scrypt$N=65536,r=8,p=1${hash}${hash}");
        assert!(compare(b"correct horse", Some(&large)).is_err());
    }

    #[test]
    fn a_token_is_long_and_never_the_same() {
        let (one, two) = (challenge(), challenge());
        assert!(one.len() == 32 && one != two);
        assert!((0..1000).all(|_| code().len() == 6));
        let (one, two) = (opaque("session"), opaque("session"));
        assert!(one.starts_with("session_") && one.len() == 44 && one != two);
        assert_eq!(
            hashed("abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn one_password_is_compared_at_a_time() {
        let passwords = Passwords::new();
        let stored = Some(hashed("correct horse"));
        let turn = passwords.turn().await.unwrap().unwrap();
        // Nobody waits for ever, whoever has the turn.
        assert!(passwords.turn().await.unwrap().is_none());
        let (compared, turn) = turn.compare("wrong".into(), stored.clone()).await.unwrap();
        assert_eq!(compared, Compared::Wrong);
        assert_eq!(passwords.0.available_permits(), 0);
        let (next, ()) = tokio::join!(passwords.turn(), async { drop(turn) });
        let next = next.unwrap().unwrap();
        let (compared, _) = next.compare("correct horse".into(), stored).await.unwrap();
        assert!(matches!(compared, Compared::Right(Some(_))));
        assert_eq!(passwords.0.available_permits(), 1);
    }

    #[tokio::test]
    async fn a_password_that_cannot_be_compared_ends_the_turn() {
        let passwords = Passwords::new();
        let turn = passwords.turn().await.unwrap().unwrap();
        let hash = "MDEyMzQ1Njc4OWFiY2RlZg==";
        let large = format!("scrypt$N=65536,r=8,p=1${hash}${hash}");
        assert!(turn.compare("any".into(), Some(large)).await.is_err());
        assert_eq!(passwords.0.available_permits(), 1);
    }
}
