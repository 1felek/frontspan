import { configured, encode } from "../../../../scripts/oas30-fixture.mjs";
import {
  captureCatalog,
  captureSelection,
} from "../../preflight/oas30/catalog.mjs";

export function admit(document, format = "json") {
  return admitText(encode(document, format), format);
}
export function selectDocument(document, format, endpoints) {
  return selectText(encode(document, format), format, endpoints);
}
export function selectText(text, format, endpoints, overrides) {
  return configured(text, format, endpoints, (request) =>
    captureSelection({ ...request, ...overrides }),
  );
}
export function admitText(text, format) {
  return configured(
    text,
    format,
    [
      {
        id: "items.list",
        name: "listItems",
        source: { method: "GET", path: "/items" },
      },
    ],
    captureCatalog,
  );
}
