import type { HTMLAttributes, ReactNode } from "react";
import { FlexItem, IconRow, Inline, Stack, Surface } from "../../primitives/layout";
import { Text } from "../../primitives/typography";
import { Icon } from "../../icons";
import { type Tone, toneIcon, toneToSemantic } from "./shared";

export interface BannerProps extends Omit<HTMLAttributes<HTMLDivElement>, "className" | "style" | "title"> {
  title: ReactNode;
  description?: ReactNode;
  tone?: Exclude<Tone, "neutral">;
  actions?: ReactNode;
}

/**
 * Page or section message with a tone icon and optional actions; danger and warning interrupt a
 * screen reader, the other tones wait their turn.
 */
export function Banner({
  title,
  description,
  tone = "info",
  actions,
  role,
  "aria-live": ariaLive,
  ...rest
}: BannerProps) {
  const liveRole = tone === "danger" || tone === "warning" ? "alert" : "status";

  return (
    <Surface
      {...rest}
      elevation="tinted"
      tone={toneToSemantic(tone)}
      element="div"
      role={role ?? liveRole}
      aria-live={ariaLive ?? (liveRole === "alert" ? "assertive" : "polite")}
    >
      <Stack
        direction={{ base: "column", md: "row" }}
        align={{ base: "stretch", md: "center" }}
        justify={{ base: "start", md: "between" }}
        gap={4}
      >
        <FlexItem grow>
          <IconRow icon={<Icon name={toneIcon(tone)} size="sm" tone={tone} />} align="start" gap={3}>
            <Stack gap={1} minWidth="0">
              <Text size="sm" weight="semibold" tone="inherit">
                {title}
              </Text>
              {description ? (
                <Text size="sm" tone="inherit">
                  {description}
                </Text>
              ) : null}
            </Stack>
          </IconRow>
        </FlexItem>
        {actions ? <Inline gap={2}>{actions}</Inline> : null}
      </Stack>
    </Surface>
  );
}
