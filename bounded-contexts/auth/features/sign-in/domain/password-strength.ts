import { COMMON_PASSWORD_WORDS } from "./common-passwords";

/**
 * The fewest characters a new password may have. The marketplace's forms say the number in their
 * words (`password_new_hint`) and hold it as `PASSWORD_MIN_LENGTH` in `views/form_fields.rs`.
 */
export const PASSWORD_MIN_LENGTH = 12;

export type PasswordWeakness = "password_too_short" | "password_too_common";

/** A new password that is too easy to guess, refused before it is stored. */
export class WeakPasswordError extends Error {
  constructor(
    public readonly code: PasswordWeakness,
    /** Whether the password was first compared with a stored one, so that the try counts as a guess at it. */
    public readonly guessed = false,
  ) {
    super("The new password is too easy to guess.");
  }
}

/**
 * Why nobody may choose `password` as a new one, or null when they may. A password that is stored
 * already is never asked: it keeps signing in until its owner changes it.
 */
export function passwordWeakness(password: string): PasswordWeakness | null {
  if ([...password].length < PASSWORD_MIN_LENGTH) return "password_too_short";
  return isCommon(password.normalize("NFKC").toLowerCase()) ? "password_too_common" : null;
}

/** What fingers run along: a keyboard's rows and columns, one or two at once, and the alphabet. */
const RUNS = [
  "12345678901234567890",
  "qwertyuiop[]",
  "qwertzuiop",
  "azertyuiop",
  "asdfghjkl;'",
  "zxcvbnm,./",
  "abcdefghijklmnopqrstuvwxyz",
  "1qaz2wsx3edc4rfv5tgb6yhn7ujm8ik,9ol.0p;/",
  "qazwsxedcrfvtgbyhnujmikolp",
  "1q2w3e4r5t6y7u8i9o0p",
  "q1w2e3r4t5y6u7i8o9p0",
  "1a2b3c4d5e6f7g8h9i",
  "a1b2c3d4e5f6g7h8i9",
  "147258369",
].flatMap((run) => [run, [...run].reverse().join("")]);
const SHORTEST_RUN = 3;

function isCommon(password: string) {
  if (COMMON_PASSWORD_WORDS.has(password.replace(/[^\p{L}]/gu, ""))) return true;
  // One short piece over and over: "123123123123", "passwordpassword".
  if (/^(.{1,8}?)\1+$/su.test(password)) return true;
  // Little is left once the runs are gone, with a key held down counted once: "qwerty123456", "112233445566".
  return withoutRuns(password.replace(/(.)\1+/gsu, "$1")).length <= SHORTEST_RUN;
}

function withoutRuns(text: string) {
  let rest = "";
  let at = 0;
  while (at < text.length) {
    let end = at + SHORTEST_RUN;
    while (end <= text.length && RUNS.some((run) => run.includes(text.slice(at, end)))) end += 1;
    const length = end - 1 - at;
    if (length < SHORTEST_RUN) rest += text[at];
    at += Math.max(length < SHORTEST_RUN ? 1 : length, 1);
  }
  return rest;
}
