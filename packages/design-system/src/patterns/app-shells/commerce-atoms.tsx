import type { HTMLAttributes, ReactNode } from "react";
import { Badge, type BadgeProps } from "../../components/feedback";

export type MarketplaceStatus = "available" | "marketOnly" | "unavailable" | "verified" | "watching";

const marketplaceStatusLabels: Record<MarketplaceStatus, string> = {
  available: "Available now",
  marketOnly: "Market only",
  unavailable: "Unavailable",
  verified: "Verified",
  watching: "Watching",
};

const marketplaceStatusTones: Record<MarketplaceStatus, BadgeProps["tone"]> = {
  available: "success",
  marketOnly: "neutral",
  unavailable: "neutral",
  verified: "success",
  watching: "warning",
};

export interface MarketStatusBadgeProps extends Omit<HTMLAttributes<HTMLSpanElement>, "className" | "style"> {
  status: MarketplaceStatus;
  label?: ReactNode;
}

/** Badge for a product's market status, with a shared tone and default wording for each. */
export function MarketStatusBadge({ status, label, ...rest }: MarketStatusBadgeProps) {
  return (
    <Badge {...rest} tone={marketplaceStatusTones[status]}>
      {label ?? marketplaceStatusLabels[status]}
    </Badge>
  );
}
