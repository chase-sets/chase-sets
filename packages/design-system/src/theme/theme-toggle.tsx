import { Monitor, Moon, Sun } from "lucide-react";
import { useId } from "react";
import type { ColorMode } from "./tokens";
import { cx } from "../utils/cx";

export type ThemePreference = ColorMode;

const options: Array<{
  value: ColorMode;
  icon: typeof Monitor;
}> = [
  { value: "system", icon: Monitor },
  { value: "light", icon: Sun },
  { value: "dark", icon: Moon },
];

export interface ThemePreferenceControlProps {
  className?: string;
  darkLabel?: string;
  label?: string;
  lightLabel?: string;
  name?: string;
  onValueChange: (preference: ColorMode) => void;
  systemLabel?: string;
  value: ColorMode;
}

export function ThemePreferenceControl({
  className,
  darkLabel = "Dark",
  label = "Color theme",
  lightLabel = "Light",
  name,
  onValueChange,
  systemLabel = "System",
  value,
}: ThemePreferenceControlProps) {
  const generatedName = useId();
  const labels: Record<ColorMode, string> = {
    dark: darkLabel,
    light: lightLabel,
    system: systemLabel,
  };

  return (
    <fieldset
      className={cx("inline-flex rounded-tokenLg border border-muted bg-surface p-1 shadow-tokenSm", className)}
      aria-label={label}
    >
      <legend className="sr-only">{label}</legend>
      {options.map((option) => {
        const Icon = option.icon;

        return (
          <label key={option.value} className="relative cursor-pointer">
            <input
              className="peer sr-only"
              type="radio"
              name={name ?? `color-theme-${generatedName}`}
              value={option.value}
              data-theme-choice={option.value}
              checked={value === option.value}
              onChange={() => onValueChange(option.value)}
            />
            <span className="ds-focus inline-flex h-9 items-center gap-1.5 rounded-tokenMd px-2.5 text-xs font-semibold text-secondary transition-colors hover:bg-surface-2 hover:text-foreground peer-checked:bg-accent peer-checked:text-accent-contrast motion-reduce:transition-none">
              <Icon className="h-3.5 w-3.5" aria-hidden="true" />
              {labels[option.value]}
            </span>
          </label>
        );
      })}
    </fieldset>
  );
}
