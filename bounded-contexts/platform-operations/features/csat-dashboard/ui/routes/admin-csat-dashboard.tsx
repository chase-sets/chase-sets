import { t } from "@chase-sets/localization";
import type { MetaFunction } from "react-router";
import { useLoaderData } from "react-router";
import { CsatAdminPage } from "../admin-page";
import type { loader } from "./admin-csat-dashboard.server";

export const meta: MetaFunction = () => [{ title: t("experience.csatAdmin.title") }];

export default function CsatDashboardRoute() {
  return <CsatAdminPage data={useLoaderData<typeof loader>()} />;
}
