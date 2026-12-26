import { createContext, forwardRef, useContext, type FormHTMLAttributes, type ReactNode } from "react";
import { cx } from "../../utils/cx";

export type FormStatus = "idle" | "submitting" | "success" | "error";

export interface FormContextValue {
  errorAnnouncement: "inline" | "summary";
  disabled: boolean;
  submitting: boolean;
  pendingSubmitter: HTMLButtonElement | HTMLInputElement | null;
  status: FormStatus;
  formId?: string;
  validationSummaryId?: string;
}

const defaultFormContext: FormContextValue = {
  errorAnnouncement: "inline",
  disabled: false,
  submitting: false,
  status: "idle",
  pendingSubmitter: null,
};

const FormContext = createContext<FormContextValue>(defaultFormContext);

/** State of the enclosing `Form`, such as whether it is submitting; outside a form it reads as idle. */
export function useFormContext(): FormContextValue {
  return useContext(FormContext);
}

export interface FormProviderProps extends Partial<FormContextValue> {
  children?: ReactNode;
}

export function FormProvider({
  children,
  errorAnnouncement = "inline",
  disabled = false,
  submitting = false,
  pendingSubmitter = null,
  status = submitting ? "submitting" : "idle",
  formId,
  validationSummaryId,
}: FormProviderProps) {
  const contextValue: FormContextValue = {
    errorAnnouncement,
    disabled,
    submitting,
    pendingSubmitter,
    status,
    formId,
    validationSummaryId,
  };

  return <FormContext.Provider value={contextValue}>{children}</FormContext.Provider>;
}

export interface FormProps extends Omit<FormHTMLAttributes<HTMLFormElement>, "style"> {
  children?: ReactNode;
  errorAnnouncement?: FormContextValue["errorAnnouncement"];
  disabled?: boolean;
  submitting?: boolean;
  status?: FormStatus;
  validationSummaryId?: string;
  spacing?: "none" | "sm" | "md" | "lg";
}

const spacingClasses = {
  none: "",
  sm: "grid gap-3",
  md: "grid gap-4",
  lg: "grid gap-6",
} satisfies Record<NonNullable<FormProps["spacing"]>, string>;

/** Form element that disables its controls while it submits and tells its fields how to announce errors. */
export const Form = forwardRef<HTMLFormElement, FormProps>(function Form(
  {
    children,
    errorAnnouncement,
    disabled = false,
    submitting = false,
    status = submitting ? "submitting" : "idle",
    validationSummaryId,
    spacing = "md",
    className,
    id,
    "aria-describedby": ariaDescribedBy,
    ...rest
  },
  ref,
) {
  const controlsDisabled = disabled || submitting;
  const describedBy = [ariaDescribedBy, validationSummaryId].filter(Boolean).join(" ") || undefined;
  return (
    <FormProvider
      errorAnnouncement={errorAnnouncement}
      disabled={disabled}
      submitting={submitting}
      status={status}
      formId={id}
      validationSummaryId={validationSummaryId}
    >
      <form
        {...rest}
        ref={ref}
        id={id}
        aria-busy={submitting || undefined}
        aria-describedby={describedBy}
        aria-disabled={disabled || undefined}
        data-form-status={status}
        data-submitting={submitting || undefined}
        className={cx(spacingClasses[spacing], className)}
      >
        {controlsDisabled ? (
          <fieldset disabled={controlsDisabled} className="contents">
            {children}
          </fieldset>
        ) : (
          children
        )}
      </form>
    </FormProvider>
  );
});
