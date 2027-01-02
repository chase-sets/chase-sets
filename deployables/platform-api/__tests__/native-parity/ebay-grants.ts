import type { Side } from "./databases";
import type { Told } from "./ebay-shelf";

/** Of a seller who signs in with a code: their tokens, and who they are at eBay. */
export const sellerTokens = { access: "parity-access-of-", refresh: "parity-refresh-of-" } as const;
/** With such a code the token is over in a second. */
export const briefly = "briefly-";

type Grant = Readonly<{
  /** What eBay answers for the code, in place of tokens, or what is special about those. */
  token?: Told;
  tokens?: Readonly<Record<string, unknown>>;
  /** What it says of the user. */
  user?: Told;
  /** What it answers, one after the other, who ends what the seller allowed. The last of them from then on. */
  ends?: readonly Told[];
}>;
let grants: Readonly<Record<string, Grant>> = {};
let during: ((side: Side) => Promise<unknown>) | undefined;
let asked: Record<Side, string[]> = { typescript: [], native: [] };

/** Has eBay answer these codes as they say from now on, and forgets what it was asked. */
export function grant(next: Readonly<Record<string, Grant>> = {}) {
  grants = next;
  asked = { typescript: [], native: [] };
}
/** What each side has asked for since. */
export const grantsAsked = (side: Side): readonly string[] => asked[side];
/** Something that happens on each side before eBay says who a user is, or ends what they allowed. */
export const meanwhile = (next?: (side: Side) => Promise<unknown>) => void (during = next);

export const tokensOf = (code: string) => ({
  access_token: sellerTokens.access + code,
  expires_in: code.startsWith(briefly) ? 1 : 7_200,
  refresh_token: sellerTokens.refresh + code,
  refresh_token_expires_in: 47_304_000,
  token_type: "User Access Token",
});

/**
 * What a seller's sign-in is answered, or nothing for what is no such request. A code is the seller's name, or ends with
 * it after a `~`. `headers` is what is to be compared of them.
 */
export async function signingIn(
  side: Side,
  method: string,
  path: string,
  authorization: string,
  headers: string,
  body: string,
): Promise<Told | undefined> {
  const isUser = path === "/commerce/identity/v1/user/";
  const form = new URLSearchParams(body);
  if (path === "/identity/v1/oauth2/token/revoke") {
    const ask = [method, path, authorization, headers, body].join(" ");
    const before = asked[side].filter((one) => one === ask).length;
    asked[side].push(ask);
    await during?.(side);
    const [, name] = (form.get("token") ?? "").split(sellerTokens.refresh);
    if (!name) return { status: 400, body: {} };
    const ends = grants[name]?.ends ?? [{ body: "" }];
    return ends[Math.min(before, ends.length - 1)];
  }
  const code = isUser ? authorization.split(`Bearer ${sellerTokens.access}`)[1] : form.get("code");
  if (isUser) await during?.(side);
  if (!isUser && (path !== "/identity/v1/oauth2/token" || form.get("grant_type") !== "authorization_code"))
    return undefined;
  asked[side].push([method, path, authorization, headers, body].join(" "));
  if (!code) return { status: 401, body: {} };
  const told = grants[code] ?? {};
  if (!isUser) return told.token ?? { body: { ...tokensOf(code), ...told.tokens } };
  const seller = code.split("~").at(-1)!;
  return told.user ?? { body: { userId: `parity-seller-${seller}`, username: seller } };
}
