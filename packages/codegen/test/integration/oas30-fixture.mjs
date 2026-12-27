import { configured, encode } from "../../../../scripts/oas30-fixture.mjs";
import { generateConfiguredTypes } from "../../../../scripts/oas30-types.mjs";
export function generateText(text, format, endpoints, overrides, paths) {
  return configured(
    text,
    format,
    endpoints,
    (request) => generateConfiguredTypes({ ...request, ...overrides }),
    paths,
  );
}
export function generateDocument(
  document,
  format,
  endpoints,
  overrides,
  paths,
) {
  return generateText(
    encode(document, format),
    format,
    endpoints,
    overrides,
    paths,
  );
}
