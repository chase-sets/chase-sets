import { createHash, randomBytes } from "node:crypto";

export type IdentitySecretAdapters = Readonly<{
  issueOpaqueToken: (prefix: string) => string;
  hashSecret: (value: string) => string;
  issueChallenge: () => string;
}>;

export function createIdentitySecretAdapters(): IdentitySecretAdapters {
  return {
    issueOpaqueToken: (prefix) => {
      const suffix = randomBytes(18).toString("hex");
      return prefix ? `${prefix}_${suffix}` : suffix;
    },
    hashSecret: (value) => createHash("sha256").update(value).digest("hex"),
    issueChallenge: () => randomBytes(24).toString("base64url"),
  };
}
