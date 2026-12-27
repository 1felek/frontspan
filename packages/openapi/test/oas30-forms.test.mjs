import { expect, test } from "vitest";
import { validForms } from "../preflight/oas30/forms.mjs";
import { formCases } from "./oas30-controls/forms.mjs";

function freeze(value) {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

test.each([...formCases()])("OAS 3.0 forms: %s", (_, json, expected) => {
  expect(validForms(freeze(json))).toBe(expected);
});
