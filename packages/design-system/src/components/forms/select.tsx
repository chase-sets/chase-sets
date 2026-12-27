import { forwardRef, useId, type SelectHTMLAttributes } from "react";
import { cx } from "../../utils/cx";
import type { ControlSize } from "../control-sizing";
import { FieldChrome, controlClassForSize, controlErrorClass, fieldDescribedBy, type BaseInputProps } from "./shared";

export interface SelectItem {
  value: string;
  label: string;
  description?: string;
  disabled?: boolean;
}

export interface NativeSelectProps
  extends Omit<SelectHTMLAttributes<HTMLSelectElement>, "className" | "style" | "size">, BaseInputProps {
  items: SelectItem[];
  placeholder?: string;
  controlSize?: ControlSize;
}

/** Labelled browser select with description, error and status text. */
export const NativeSelect = forwardRef<HTMLSelectElement, NativeSelectProps>(function NativeSelect(
  {
    id,
    label,
    description,
    error,
    status,
    counter,
    required,
    hideLabel,
    items,
    placeholder,
    controlSize = "md",
    "aria-describedby": ariaDescribedBy,
    ...rest
  },
  ref,
) {
  const fallbackId = useId();
  const inputId = id ?? fallbackId;

  return (
    <FieldChrome
      label={label}
      description={description}
      error={error}
      status={status}
      counter={counter}
      required={required}
      hideLabel={hideLabel}
      htmlFor={inputId}
    >
      <select
        {...rest}
        id={inputId}
        ref={ref}
        required={required}
        aria-describedby={fieldDescribedBy({
          inputId,
          description,
          error,
          status,
          counter,
          describedBy: ariaDescribedBy,
        })}
        aria-invalid={!!error || undefined}
        className={cx(controlClassForSize(controlSize), !!error && controlErrorClass)}
      >
        {placeholder ? <option value="">{placeholder}</option> : null}
        {items.map((item) => (
          <option key={item.value} value={item.value} disabled={item.disabled}>
            {item.label}
          </option>
        ))}
      </select>
    </FieldChrome>
  );
});
NativeSelect.displayName = "NativeSelect";
