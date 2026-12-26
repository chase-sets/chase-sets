import { createRef, type ReactNode } from "react";
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  Checkbox,
  CheckboxGroup,
  CurrencyInput,
  HiddenInput,
  NativeSelect,
  PasswordInput,
  Textarea,
  TextInput,
} from "../components/forms";
import { ChaseRoot } from "../theme/provider";

function renderInRoot(ui: ReactNode) {
  return render(<ChaseRoot>{ui}</ChaseRoot>);
}

describe("form control refs", () => {
  it("reach each control's natural focusable element", () => {
    const textInputRef = createRef<HTMLInputElement>();
    const textareaRef = createRef<HTMLTextAreaElement>();
    const nativeSelectRef = createRef<HTMLSelectElement>();
    const currencyInputRef = createRef<HTMLInputElement>();
    const checkboxRef = createRef<HTMLInputElement>();
    const checkboxGroupRef = createRef<HTMLInputElement>();
    const passwordInputRef = createRef<HTMLInputElement>();
    const hiddenInputRef = createRef<HTMLInputElement>();

    renderInRoot(
      <>
        <TextInput id="ref-text" ref={textInputRef} label="Text" />
        <Textarea id="ref-textarea" ref={textareaRef} label="Textarea" />
        <NativeSelect id="ref-native-select" ref={nativeSelectRef} label="Native select" items={[]} />
        <CurrencyInput id="ref-currency" ref={currencyInputRef} label="Currency" currencyCode="USD" />
        <Checkbox id="ref-checkbox" ref={checkboxRef} label="Checkbox" />
        <CheckboxGroup
          id="ref-checkbox-group"
          ref={checkboxGroupRef}
          label="Checkbox group"
          values={[]}
          items={[{ value: "one", label: "One" }]}
        />
        <PasswordInput id="ref-password" ref={passwordInputRef} label="Password" />
        <HiddenInput id="ref-hidden" ref={hiddenInputRef} />
      </>,
    );

    expect(textInputRef.current).toBe(document.getElementById("ref-text"));
    expect(textareaRef.current).toBe(document.getElementById("ref-textarea"));
    expect(nativeSelectRef.current).toBe(document.getElementById("ref-native-select"));
    expect(currencyInputRef.current).toBe(document.getElementById("ref-currency"));
    expect(checkboxRef.current).toBe(document.getElementById("ref-checkbox"));
    expect(checkboxGroupRef.current?.type).toBe("checkbox");
    expect(passwordInputRef.current).toBe(document.getElementById("ref-password"));
    expect(hiddenInputRef.current).toBe(document.getElementById("ref-hidden"));
  });

  it("keeps the public component display names", () => {
    expect(TextInput.displayName).toBe("TextInput");
    expect(Textarea.displayName).toBe("Textarea");
    expect(NativeSelect.displayName).toBe("NativeSelect");
    expect(CurrencyInput.displayName).toBe("CurrencyInput");
    expect(Checkbox.displayName).toBe("Checkbox");
    expect(CheckboxGroup.displayName).toBe("CheckboxGroup");
    expect(PasswordInput.displayName).toBe("PasswordInput");
    expect(HiddenInput.displayName).toBe("HiddenInput");
  });
});
