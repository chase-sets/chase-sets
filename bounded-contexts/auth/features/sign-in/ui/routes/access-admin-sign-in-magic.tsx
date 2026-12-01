import type { MetaFunction } from "react-router";
import { useLoaderData } from "react-router";
import { adminAuthHostConfig } from "../../../../support/route-support/host-config";
import {
  MagicLinkLandingPage,
  type MagicLinkLandingLoaderData,
} from "../../../../support/route-support/magic-link-landing";
import type { loader } from "./access-admin-sign-in-magic.server";

export const meta: MetaFunction = () => [{ title: adminAuthHostConfig.titles.signIn }];

export default function AccessAdminMagicLinkLandingRoute() {
  const data = useLoaderData<typeof loader>() as MagicLinkLandingLoaderData;
  return <MagicLinkLandingPage data={data} />;
}
