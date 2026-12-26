import type { ReactNode } from "react";
import { Icon, type IconName } from "../../icons";
import { cx } from "../../utils/cx";
import { Grid } from "../../primitives/layout";
import { Card } from "../data-display/card";
import { statusClasses, type StatusTone } from "./shared";

export interface DetailConfidenceModuleProps {
  title: ReactNode;
  description?: ReactNode;
  items: Array<{ label: string; value: ReactNode; icon?: IconName; tone?: StatusTone }>;
}

/** Card of labelled facts with icons, in two columns when there is room. */
export function DetailConfidenceModule({ title, description, items }: DetailConfidenceModuleProps) {
  return (
    <Card elevation="tinted">
      <Card.Header>
        <Card.Title>{title}</Card.Title>
        {description ? <Card.Description>{description}</Card.Description> : null}
      </Card.Header>
      <Card.Body>
        <Grid columns={{ base: 1, sm: 2 }} gap={3}>
          {items.map((item) => (
            <div key={item.label} className="flex gap-3 rounded-tokenMd border border-border bg-surface-2 p-3">
              <div className={cx("mt-0.5", item.tone ? statusClasses[item.tone].split(" ").at(-1) : "text-trust")}>
                <Icon name={item.icon ?? "check"} size="md" tone="inherit" />
              </div>
              <div>
                <div className="text-xs font-medium text-tertiary">{item.label}</div>
                <div className="text-sm font-semibold leading-5 text-foreground">{item.value}</div>
              </div>
            </div>
          ))}
        </Grid>
      </Card.Body>
    </Card>
  );
}

export interface SpecificationListProps {
  title?: ReactNode;
  specs: Array<{ label: string; value: ReactNode }>;
}

/** Card of label and value pairs, such as a product's details. */
export function SpecificationList({ title, specs }: SpecificationListProps) {
  return (
    <Card elevation="tinted">
      {title ? (
        <Card.Header>
          <Card.Title>{title}</Card.Title>
        </Card.Header>
      ) : null}
      <Card.Body>
        <dl className="grid gap-0">
          {specs.map((spec) => (
            <div
              key={spec.label}
              className="grid grid-cols-[minmax(8rem,0.8fr)_1fr] gap-3 border-b border-border py-2.5 first:pt-0 last:border-b-0 last:pb-0"
            >
              <dt className="text-sm text-tertiary">{spec.label}</dt>
              <dd className="m-0 text-sm font-semibold text-foreground">{spec.value}</dd>
            </div>
          ))}
        </dl>
      </Card.Body>
    </Card>
  );
}
