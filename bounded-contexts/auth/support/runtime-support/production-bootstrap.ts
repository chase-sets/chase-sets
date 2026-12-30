import type { AuthServices } from "./services";
import { passwordWeakness } from "../../features/sign-in/domain/password-strength";
import { getPasswordCredentialByUserId, upsertPasswordCredential } from "../auth-support/store";

export type PlatformAdminPasswordBootstrapConfig = Readonly<{
  userId: string;
  credentialId: string;
  password: string;
}>;

export async function bootstrapPlatformAdminPassword(
  services: AuthServices,
  config: PlatformAdminPasswordBootstrapConfig,
) {
  if (!config.password.trim()) {
    throw new Error("PLATFORM_ADMIN_PASSWORD is required.");
  }

  // This runs on every deploy, so a weak password that is already in use keeps working until somebody changes it.
  if (passwordWeakness(config.password)) {
    const stored = await getPasswordCredentialByUserId(services.db, config.userId);
    const { valid } = await services.auth.verifyPassword(config.password, stored?.secret_hash ?? null);
    if (!valid) {
      throw new Error("PLATFORM_ADMIN_PASSWORD is too short or too easy to guess for a new password.");
    }
  }

  await upsertPasswordCredential(services.db, {
    userId: config.userId,
    credentialId: config.credentialId,
    secretHash: await services.auth.hashPassword(config.password),
  });
}
