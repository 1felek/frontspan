// Grouped endpoint input and exposed success data types. These describe the
// exposed contract only; no transport wrapper or service signature is implied.
import type { ExposedContract, Media } from "@frontspan/core";
import { keyword, union, type Member, type TypeExpr } from "./ast.js";
import type { Report } from "./diagnostics.js";
import type { SchemaTypes, Usage } from "./schema.js";
import { compare } from "./syntax.js";

type Endpoint = Readonly<ExposedContract>;
type Group = "path" | "query" | "headers";

const groups: readonly Group[] = ["path", "query", "headers"];
const groupOf = { path: "path", query: "query", header: "headers" } as const;

const jsonMedia =
  /^application\/(?:json|[!#$%&'*.^_`|~0-9a-z-]+(?:\.[!#$%&'*^_`|~0-9a-z-]+)*\+json)$/;

function isJson(contentType: string): boolean {
  const semicolon = contentType.indexOf(";");
  const essence = (
    semicolon < 0 ? contentType : contentType.slice(0, semicolon)
  )
    .trim()
    .toLowerCase();
  return jsonMedia.test(essence);
}

export class EndpointTypes {
  constructor(
    private readonly schemas: SchemaTypes,
    private readonly report: Report,
  ) {}

  /** `{ path; query?; headers?; body? }`, with only the groups that apply. */
  input(endpoint: Endpoint, usage: Usage): TypeExpr {
    const endpointId = endpoint.id;
    const members = new Map<Group, Member[]>(groups.map((g) => [g, []]));
    const seen = new Map<Group, Set<string>>(groups.map((g) => [g, new Set()]));
    const parameters = [...endpoint.parameters].sort(
      (a, b) => compare(a.in, b.in) || compare(a.name, b.name),
    );
    for (const parameter of parameters) {
      if (!Object.hasOwn(groupOf, parameter.in)) {
        this.report({
          code: "GEN_INPUT_UNSUPPORTED",
          message:
            parameter.in === "cookie"
              ? "Cookie parameters are supplied by the application adapter, not generated input."
              : "A parameter location is not supported in generated input.",
          endpointId,
        });
        continue;
      }
      const group = groupOf[parameter.in as keyof typeof groupOf];
      const identity =
        group === "headers" ? parameter.name.toLowerCase() : parameter.name;
      if (seen.get(group)!.has(identity)) {
        this.report({
          code: "GEN_INPUT_UNSUPPORTED",
          message: "Two parameters share a name in one input group.",
          endpointId,
        });
        continue;
      }
      seen.get(group)!.add(identity);
      members.get(group)!.push({
        key: parameter.name,
        optional: !parameter.required,
        type: this.schemas.use(parameter.schema, usage, true),
        doc: this.schemas.doc(parameter.schema),
      });
    }
    const input: Member[] = [];
    for (const group of groups) {
      const list = members.get(group)!.sort((a, b) => compare(a.key, b.key));
      if (list.length === 0) continue;
      input.push({
        key: group,
        optional: list.every((member) => member.optional),
        type: { kind: "object", members: list },
        doc: [],
      });
    }
    if (endpoint.request !== undefined) {
      const schema = this.body(endpoint.request.media, endpointId);
      input.push({
        key: "body",
        optional: !endpoint.request.required,
        type:
          schema === undefined
            ? keyword("never")
            : this.schemas.use(schema, usage, true),
        doc: [],
      });
    }
    // No declared input: only an empty object is accepted.
    if (input.length === 0)
      return { kind: "object", members: [], index: keyword("never") };
    return { kind: "object", members: input };
  }

  /** The exposed success body type, or `void` for an empty endpoint. */
  data(endpoint: Endpoint, usage: Usage): TypeExpr {
    const endpointId = endpoint.id;
    const fail = (message: string) => {
      this.report({ code: "GEN_RESPONSE_UNSUPPORTED", message, endpointId });
      return keyword("never");
    };
    const success = [...endpoint.success].sort((a, b) =>
      compare(a.status, b.status),
    );
    if (
      success.some(
        ({ status, media }) =>
          (status === "204" || status === "205") && media.length > 0,
      )
    )
      return fail("A bodyless success status declares response media.");
    switch (endpoint.responseKind) {
      case "empty":
        if (success.some((response) => response.media.length > 0))
          return fail("An empty endpoint declares success response media.");
        return keyword("void");
      case "binary":
        return fail(
          "Binary response data depends on the shared transport contract.",
        );
      case "paginated":
        return fail("Paginated response projection is not generated.");
      case "data":
        break;
      default:
        return fail("The endpoint response kind is not supported.");
    }
    const mapping = endpoint.responseMapping;
    if (
      mapping !== undefined &&
      (Object.keys(mapping).length !== 1 || mapping.data !== "")
    )
      return fail("A non-identity response mapping is not generated.");
    const bodied = success.filter((response) => response.media.length > 0);
    if (bodied.length === 0)
      return fail("A data endpoint declares no success response body.");
    if (bodied.length !== success.length)
      return fail(
        "Success responses mix bodies and bodyless statuses; an explicit response choice is required.",
      );
    const schemas: string[] = [];
    for (const response of bodied) {
      const schema = this.body(response.media, endpointId);
      if (schema !== undefined && !schemas.includes(schema))
        schemas.push(schema);
    }
    if (schemas.length === 0) return keyword("never");
    return union(schemas.map((id) => this.schemas.use(id, usage, false)));
  }

  /** The single schema shared by a body's media declarations, JSON required. */
  private body(
    media: readonly Media[],
    endpointId: string,
  ): string | undefined {
    const fail = (message: string) => {
      this.report({ code: "GEN_MEDIA_UNSUPPORTED", message, endpointId });
      return undefined;
    };
    if (!media.some((entry) => isJson(entry.contentType)))
      return fail(
        "Only JSON bodies are generated; other media depend on the shared transport contract.",
      );
    const schemas = new Set(media.map((entry) => entry.schema));
    if (schemas.has(undefined))
      return fail("A body media declaration has no schema.");
    if (schemas.size !== 1)
      return fail(
        "Body media declarations use different schemas; an explicit media choice is required.",
      );
    return [...schemas][0];
  }
}
