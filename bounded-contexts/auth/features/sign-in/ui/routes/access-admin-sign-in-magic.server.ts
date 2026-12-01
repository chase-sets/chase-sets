import { adminAuthHost } from "../../../../support/route-support/auth-host.server";
import { adminAuthHostConfig } from "../../../../support/route-support/host-config";
import { createMagicLinkLandingLoader } from "../../../../support/route-support/magic-link-landing";

export const loader = createMagicLinkLandingLoader({
  authHost: adminAuthHost,
  signInPath: adminAuthHostConfig.signInPath,
});
