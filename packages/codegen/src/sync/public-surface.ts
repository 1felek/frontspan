import ts from "typescript";
import type { Artifact } from "../internal/contracts.js";
import { sha256, utf8Length } from "../internal/digest.mjs";
import { canonicalJson } from "../plan/canonical.js";
import {
  isExportName,
  isModulePath,
  moduleSpecifier,
} from "../types/syntax.js";

const typeSpace = 1;
const valueSpace = 2;
const namespaceSpace = 4;
const externalModules = new Set([
  "@frontspan/http",
  "@tanstack/react-query",
  "zod/v4",
]);
const maxArtifactBytes = 16 * 1024 * 1024;
const maxExports = 100_000;

type Binding =
  | { kind: "local"; space: number }
  | { kind: "alias"; module: string; name: string; typeOnly: boolean }
  | { kind: "namespace"; module: string; typeOnly: boolean };
type Module = { exports: Map<string, Binding>; dependencies: Set<string> };
type Resolved = {
  module: string;
  name: string;
  space: number;
  namespace?: string;
};
export type ObservedExport = Readonly<{
  path: string;
  name: string;
  space: number;
  signatureDigest: string;
  originPath: string;
}>;

const fail = (): never => {
  throw new Error("Unsupported or incomplete finalized public surface");
};
const digest = (value: unknown) => sha256(canonicalJson(value));

/** Observe the closed generated-module subset. No compiler host operation reads or writes files. */
export function observePublicSurface(artifacts: readonly Artifact[]) {
  const files = new Map<string, Artifact>();
  const sources = new Map<string, ts.SourceFile>();
  let byteCount = 0;
  for (const file of artifacts) {
    byteCount += utf8Length(file.content);
    if (
      byteCount > maxArtifactBytes ||
      !isModulePath(file.path) ||
      files.has(file.path) ||
      !file.content.isWellFormed() ||
      file.digest !== sha256(file.content)
    )
      fail();
    files.set(file.path, file);
    sources.set(
      file.path,
      ts.createSourceFile(
        file.path,
        file.content,
        ts.ScriptTarget.ESNext,
        true,
        ts.ScriptKind.TS,
      ),
    );
  }
  const program = ts.createProgram(
    [...sources.keys()],
    { noLib: true, noResolve: true, types: [] },
    {
      getSourceFile: (name) => sources.get(name),
      getDefaultLibFileName: () => "",
      writeFile: fail,
      getCurrentDirectory: () => "",
      getDirectories: () => [],
      fileExists: (name) => sources.has(name),
      readFile: (name) => files.get(name)?.content,
      getCanonicalFileName: (name) => name,
      useCaseSensitiveFileNames: () => true,
      getNewLine: () => "\n",
    },
  );
  if (program.getSyntacticDiagnostics().length) fail();
  const checker = program.getTypeChecker();
  const modules = new Map<string, Module>();
  const namedImports: {
    module: string;
    name: string;
    space: number;
    namespaceMember?: boolean;
  }[] = [];
  for (const [path, source] of sources) {
    const file = files.get(path)!;
    if (
      source.referencedFiles.length ||
      source.typeReferenceDirectives.length ||
      source.libReferenceDirectives.length
    )
      fail();
    const supported = new Map(
      file.dependencies.map((target) => [
        moduleSpecifier(path, target),
        target,
      ]),
    );
    const mod: Module = { exports: new Map(), dependencies: new Set() };
    modules.set(path, mod);
    const target = (specifier: ts.Node | undefined, external: boolean) => {
      if (!specifier || !ts.isStringLiteral(specifier)) return fail();
      if (external && externalModules.has(specifier.text)) return;
      const mapped = supported.get(specifier.text);
      if (mapped === undefined || mapped === path || !files.has(mapped))
        return fail();
      mod.dependencies.add(mapped);
      return mapped;
    };
    const add = (name: ts.Node, binding: Binding) => {
      if (
        !ts.isIdentifier(name) ||
        !isExportName(name.text) ||
        mod.exports.has(name.text)
      )
        return fail();
      mod.exports.set(name.text, binding);
    };
    const namespaces = new Map<
      ts.Symbol,
      { module: string; typeOnly: boolean }
    >();
    for (const statement of source.statements) {
      if (!ts.isImportDeclaration(statement)) continue;
      const clause = statement.importClause;
      const identifier = clause?.namedBindings;
      if (!identifier || !ts.isNamespaceImport(identifier)) continue;
      const module = target(statement.moduleSpecifier, true);
      if (!module) continue;
      const symbol = checker.getSymbolAtLocation(identifier.name);
      if (!symbol || namespaces.has(symbol)) return fail();
      namespaces.set(symbol, { module, typeOnly: clause.isTypeOnly });
    }
    const inspect = (node: ts.Node) => {
      if (
        ts.isModuleDeclaration(node) ||
        ts.isImportEqualsDeclaration(node) ||
        (ts.isCallExpression(node) &&
          node.expression.kind === ts.SyntaxKind.ImportKeyword)
      )
        fail();
      if (ts.isIdentifier(node) && !ts.isNamespaceImport(node.parent)) {
        const symbol = checker.getSymbolAtLocation(node);
        const namespace = symbol && namespaces.get(symbol);
        if (namespace) {
          const parent = node.parent;
          const qualified = ts.isQualifiedName(parent) && parent.left === node;
          const access =
            ts.isPropertyAccessExpression(parent) && parent.expression === node;
          const name = qualified ? parent.right : access ? parent.name : fail();
          const needsValue = access || ts.isTypeQueryNode(parent.parent);
          if (
            (access && namespace.typeOnly) ||
            ts.isQualifiedName(parent.parent)
          )
            return fail();
          namedImports.push({
            module: namespace.module,
            name: name.text,
            space: needsValue ? valueSpace : typeSpace,
            namespaceMember: true,
          });
        }
      }
      if (ts.isImportTypeNode(node)) {
        if (node.attributes || !ts.isLiteralTypeNode(node.argument))
          return fail();
        const module = target(node.argument.literal, false)!;
        if (node.qualifier) {
          if (!ts.isIdentifier(node.qualifier)) return fail();
          namedImports.push({
            module,
            name: node.qualifier.text,
            space: node.isTypeOf ? valueSpace : typeSpace,
          });
        }
      }
      ts.forEachChild(node, inspect);
    };
    for (const stmt of source.statements) {
      if (ts.isImportDeclaration(stmt)) {
        if (stmt.attributes) fail();
        const module = target(stmt.moduleSpecifier, true);
        const clause = stmt.importClause;
        if (module && clause) {
          if (clause.name) fail();
          if (clause.namedBindings && ts.isNamedImports(clause.namedBindings))
            for (const entry of clause.namedBindings.elements)
              namedImports.push({
                module,
                name: (entry.propertyName ?? entry.name).text,
                space:
                  entry.isTypeOnly || clause.isTypeOnly
                    ? typeSpace | valueSpace | namespaceSpace
                    : valueSpace,
              });
        }
      } else if (ts.isExportDeclaration(stmt)) {
        const clause = stmt.exportClause;
        if (!clause || stmt.attributes) return fail();
        if (
          ts.isNamedExports(clause) &&
          clause.elements.length === 0 &&
          !stmt.moduleSpecifier
        )
          continue;
        const module = target(stmt.moduleSpecifier, false)!;
        if (ts.isNamespaceExport(clause)) {
          add(clause.name, {
            kind: "namespace",
            module,
            typeOnly: stmt.isTypeOnly,
          });
        } else {
          for (const entry of clause.elements) {
            const name = entry.propertyName ?? entry.name;
            if (!ts.isIdentifier(name)) fail();
            add(entry.name, {
              kind: "alias",
              module,
              name: name.text,
              typeOnly: stmt.isTypeOnly || entry.isTypeOnly,
            });
          }
        }
      } else {
        if (ts.isExportAssignment(stmt)) fail();
        const modifiers = ts.canHaveModifiers(stmt)
          ? ts.getModifiers(stmt)
          : undefined;
        if (modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword))
          fail();
        if (modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
          if (modifiers.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword))
            fail();
          if (
            ts.isTypeAliasDeclaration(stmt) ||
            ts.isInterfaceDeclaration(stmt)
          )
            add(stmt.name, { kind: "local", space: typeSpace });
          else if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body)
            add(stmt.name, { kind: "local", space: valueSpace });
          else if (
            ts.isVariableStatement(stmt) &&
            stmt.declarationList.flags & ts.NodeFlags.Const
          ) {
            for (const entry of stmt.declarationList.declarations) {
              if (!entry.initializer) fail();
              add(entry.name, { kind: "local", space: valueSpace });
            }
          } else fail();
        }
      }
      inspect(stmt);
    }
  }

  const resolve = (module: string, name: string): Resolved => {
    const visited = new Set<string>();
    let mask = typeSpace | valueSpace | namespaceSpace;
    for (;;) {
      const key = JSON.stringify([module, name]);
      const entry = modules.get(module)?.exports.get(name);
      if (!entry || visited.has(key)) return fail();
      visited.add(key);
      if (entry.kind === "local")
        return { module, name, space: entry.space & mask };
      if (entry.typeOnly) mask &= ~valueSpace;
      if (entry.kind === "namespace")
        return {
          module,
          name,
          space: (namespaceSpace | valueSpace) & mask,
          namespace: entry.module,
        };
      module = entry.module;
      name = entry.name;
    }
  };
  for (const { module, name, space, namespaceMember } of namedImports) {
    const binding = resolve(module, name);
    // Emitters access concrete exports through an import namespace. Do not
    // admit a nested module namespace whose subsequent uses are unverified.
    if (!(binding.space & space) || (namespaceMember && binding.namespace))
      fail();
  }
  for (const [module, { exports }] of modules)
    for (const name of exports.keys()) resolve(module, name);

  // A dependency fingerprint is deliberately not a TypeScript assignability proof.
  // Include transitive finalized bytes (not only re-export text), with cycles by path.
  const cached = new Map<string, string>();
  const fingerprint = (root: string) => {
    const prior = cached.get(root);
    if (prior) return prior;
    const seen = new Set<string>();
    const pending = [root];
    while (pending.length) {
      const path = pending.pop()!;
      if (seen.has(path)) continue;
      seen.add(path);
      for (const child of modules.get(path)!.dependencies) pending.push(child);
    }
    const next = digest(
      [...seen].sort().map((path) => [path, files.get(path)!.digest]),
    );
    cached.set(root, next);
    return next;
  };
  const observed = new Map<string, ObservedExport>();
  const barrels = artifacts.filter(({ kind }) => kind === "barrel");
  if (artifacts.length && !barrels.length) fail();
  for (const { path } of barrels) {
    const pending = [
      { module: path, prefix: "", parents: [path], typeOnly: false },
    ];
    while (pending.length) {
      const { module, prefix, parents, typeOnly } = pending.pop()!;
      for (const name of modules.get(module)!.exports.keys()) {
        const binding = resolve(module, name);
        const qualified = prefix + name;
        const space = typeOnly ? binding.space & ~valueSpace : binding.space;
        const key = JSON.stringify([path, qualified]);
        if (observed.size >= maxExports || observed.has(key)) fail();
        observed.set(key, {
          path,
          name: qualified,
          space,
          originPath: binding.namespace ?? binding.module,
          signatureDigest: digest([
            binding.module,
            binding.name,
            space,
            binding.namespace ?? fingerprint(binding.module),
          ]),
        });
        if (binding.namespace) {
          if (parents.includes(binding.namespace) || parents.length >= 64)
            fail();
          pending.push({
            module: binding.namespace,
            prefix: qualified + ".",
            parents: [...parents, binding.namespace],
            typeOnly: typeOnly || !(space & valueSpace),
          });
        }
      }
    }
  }
  return observed;
}
