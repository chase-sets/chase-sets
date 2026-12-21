import { t as tAdminWeb } from "@chase-sets/localization";
import { t } from "../localization/translator";
import { useState, type ReactNode } from "react";
import {
  AdminShell,
  ChaseRoot,
  RouterMotionBoundary,
  SellerBadge,
  type ColorMode,
  type NavigationItem,
} from "@chase-sets/design-system";
import { RouterLinkAdapter } from "@chase-sets/design-system/react-router";
import { CatalogAdminProviders } from "./providers";

export function CatalogAdminLayout({
  topNavItems,
  topNavActiveKey,
  activeKey,
  navItems,
  actions,
  children,
}: {
  topNavItems?: readonly NavigationItem[];
  topNavActiveKey?: string;
  activeKey: string;
  navItems: readonly NavigationItem[];
  actions?: ReactNode;
  children: ReactNode;
}) {
  const [colorMode] = useState<ColorMode>("system");

  return (
    <ChaseRoot colorMode={colorMode} linkComponent={RouterLinkAdapter}>
      <CatalogAdminProviders>
        <AdminShell
          brand={<SellerBadge name={t("catalog.support.shellSupport.shell.layout.catalog.ops")} verified />}
          topNavItems={topNavItems ? [...topNavItems] : []}
          topNavActiveKey={topNavActiveKey}
          navItems={[...navItems]}
          activeKey={activeKey}
          actions={actions}
          moreLabel={tAdminWeb("adminWeb.app.adminShell.more")}
          sectionsLabel={tAdminWeb("adminWeb.app.adminShell.sections")}
          currentSectionLabel={tAdminWeb("adminWeb.app.adminShell.current.section")}
        >
          <RouterMotionBoundary>{children}</RouterMotionBoundary>
        </AdminShell>
      </CatalogAdminProviders>
    </ChaseRoot>
  );
}
