import { forwardRef, useId, type InputHTMLAttributes } from "react";
import { cx } from "../../utils/cx";
import type { ControlSize } from "../control-sizing";
import { FieldChrome, controlClassForSize, controlErrorClass, fieldDescribedBy, type BaseInputProps } from "./shared";

export interface TextInputProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, "className" | "style" | "size">, BaseInputProps {
  controlSize?: ControlSize;
}

/** Labelled single-line text field with description, error and status text. */
export const TextInput = forwardRef<HTMLInputElement, TextInputProps>(function TextInput(
  {
    id,
    label,
    description,
    error,
    status,
    counter,
    required,
    hideLabel,
    type = "text",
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
      <input
        {...rest}
        id={inputId}
        ref={ref}
        required={required}
        type={type}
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
      />
    </FieldChrome>
  );
});
TextInput.displayName = "TextInput";
