import type { ReactNode } from "react";
import type { IconName } from "../../icons";

export interface NavigationItem {
  key: string;
  label: string;
  icon?: IconName;
  badge?: string;
  href?: string;
  placement?: "primary" | "utility";
  avatar?: ReactNode;
  children?: NavigationItem[];
}
