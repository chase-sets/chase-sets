import { describe, expect, it } from "vitest";
import { PASSWORD_MIN_LENGTH, passwordWeakness } from "./password-strength";

describe("passwordWeakness", () => {
  it.each(["", "short", "Tr0ub4dor&3", "elevenchars", "\u{1F0CF}".repeat(11)])(
    "refuses %j as too short",
    (password) => {
      expect([...password].length).toBeLessThan(PASSWORD_MIN_LENGTH);
      expect(passwordWeakness(password)).toBe("password_too_short");
    },
  );

  it.each([
    // The words, in any case and with anything but letters added.
    "password1234",
    "Password@2026",
    "P-a-s-s-w-o-r-d 1",
    "chase-sets-2026",
    "ILoveYou!!!!",
    "worldofwarcraft",
    "\uFF50\uFF41\uFF53\uFF53\uFF57\uFF4F\uFF52\uFF441234",
    // Typed along the keyboard, or counted.
    "qwertyuiop[]",
    "qwerty123456",
    "Qwerty123456!",
    "1q2w3e4r5t6y",
    "1qaz2wsx3edc",
    "zaq12wsxcde3",
    "azerty123456",
    "asdfghjkl123",
    "123456789012",
    "0987654321098",
    "1234567891011",
    "112233445566",
    "abcdefghijkl",
    // One piece repeated.
    "aaaaaaaaaaaa",
    "            ",
    "123123123123",
    "passwordpassword",
    "hunter2hunter2",
  ])("refuses %j as too common", (password) => {
    expect(passwordWeakness(password)).toBe("password_too_common");
  });

  it.each([
    "a new password",
    "twelve chars",
    "correct horse battery staple",
    "my password is long",
    "tofu basin crater",
    "lower-case-words",
    "493017586220",
    "kX7#pQ2m!vR9",
    "buy-now-probe-3f9a1c",
    "пароль от сарая",
  ])("allows %j: no rule about symbols, digits or capitals", (password) => {
    expect(passwordWeakness(password)).toBeNull();
  });
});
