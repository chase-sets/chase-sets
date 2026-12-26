export type FormValues = Record<string, string>;
export type FormFieldErrors<TValues extends FormValues> = Partial<Record<keyof TValues, readonly string[]>>;

export interface NormalizedFormErrors<TValues extends FormValues> {
  fieldErrors: FormFieldErrors<TValues>;
  formErrors: readonly string[];
}

export type FormValidationResult<TValues extends FormValues> =
  | NormalizedFormErrors<TValues>
  | Partial<Record<keyof TValues | "_form", string | readonly string[] | undefined>>
  | null
  | undefined;

function toErrorList(value: string | readonly string[] | undefined): readonly string[] {
  if (!value) {
    return [];
  }
  if (typeof value === "string") {
    return value ? [value] : [];
  }
  return value.filter((error) => error.length > 0);
}

function isNormalizedFormErrors<TValues extends FormValues>(
  errors: Exclude<FormValidationResult<TValues>, null | undefined>,
): errors is NormalizedFormErrors<TValues> {
  return "fieldErrors" in errors || "formErrors" in errors;
}

/** Turns the error shapes a form action can return into lists of field errors and form errors. */
export function normalizeFormErrors<TValues extends FormValues>(
  errors: FormValidationResult<TValues>,
): NormalizedFormErrors<TValues> {
  if (!errors) {
    return { fieldErrors: {}, formErrors: [] };
  }

  if (isNormalizedFormErrors(errors)) {
    return {
      fieldErrors: errors.fieldErrors ?? {},
      formErrors: errors.formErrors ?? [],
    };
  }

  const fieldErrors: Partial<Record<keyof TValues, readonly string[]>> = {};
  const formErrors = toErrorList(errors._form);

  for (const [name, value] of Object.entries(errors)) {
    if (name === "_form") {
      continue;
    }
    const list = toErrorList(value);
    if (list.length > 0) {
      fieldErrors[name as keyof TValues] = list;
    }
  }

  return { fieldErrors, formErrors };
}

/** The first error message for a field, or nothing when it has none. */
export function firstFieldError<TValues extends FormValues>(
  errors: NormalizedFormErrors<TValues>,
  name: keyof TValues,
): string | undefined {
  return errors.fieldErrors[name]?.[0];
}
