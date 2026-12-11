import { existsSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join } from "node:path";

import type { RuleTester } from "oxlint/plugins-dev";
import { z } from "zod";

type Rule = Parameters<RuleTester["run"]>[1];
type Context = Parameters<NonNullable<Rule["create"]>>[0];
type Visitor = ReturnType<NonNullable<Rule["create"]>>;
type Argument = Parameters<NonNullable<Visitor["CallExpression"]>>[0]["arguments"][number];
const builtins = new Set(builtinModules);

function specifier(node: Argument): string | undefined {
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0)
    return node.quasis[0]?.value.cooked ?? undefined;
  return undefined;
}

const manifestSchema = z.object({
  name: z.string().optional(),
  dependencies: z.record(z.string(), z.string()).optional(),
  devDependencies: z.record(z.string(), z.string()).optional(),
  peerDependencies: z.record(z.string(), z.string()).optional(),
  optionalDependencies: z.record(z.string(), z.string()).optional(),
  imports: z.record(z.string(), z.unknown()).optional(),
});
type Manifest = { names: ReadonlySet<string>; aliases: Readonly<Record<string, unknown>> };
const noManifest: Manifest = { names: new Set(), aliases: {} };
const manifests = new Map<string, Manifest>();

function readManifest(manifest: string): Manifest {
  const { name, imports, ...fields } = manifestSchema.parse(
    JSON.parse(readFileSync(manifest, "utf8")),
  );
  return {
    names: new Set([
      ...(name === undefined ? [] : [name]),
      ...Object.values(fields).flatMap((entries) => Object.keys(entries ?? {})),
    ]),
    aliases: imports ?? {},
  };
}

/** The nearest manifest above `file`: its own name, everything it declares (dev included) and its `#` aliases. */
function nearestManifest(file: string): Manifest {
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    const manifest = join(dir, "package.json");
    if (!manifests.has(manifest) && existsSync(manifest))
      manifests.set(manifest, readManifest(manifest));
    const found = manifests.get(manifest);
    if (found !== undefined) return found;
    if (dirname(dir) === dir) return noManifest;
  }
}

/** Every string target of a `package.json#imports` entry, through conditions and fallback arrays. */
function aliasTargets(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap((entry) => aliasTargets(entry));
  if (typeof value === "object" && value !== null)
    return Object.values(value).flatMap((entry) => aliasTargets(entry));
  return [];
}

/**
 * The package specifiers an exact `#` alias resolves to; local targets (`./x`) need no package.
 * Wildcard aliases are intentionally unsupported: Node picks the most specific matching pattern, which
 * is more resolver than a habit-catching lint should carry, and the repo has none. They fail closed
 * with a message to use exact aliases, rather than risk hiding an undeclared target.
 */
function packageTargets(alias: string, aliases: Manifest["aliases"]): string[] | undefined {
  if (!Object.hasOwn(aliases, alias)) return undefined;
  return aliasTargets(aliases[alias]).filter((target) => !target.startsWith("."));
}

function importsOutside(
  context: Context,
  allowed: ReadonlySet<string>,
  where: string,
  aliases: Manifest["aliases"] = {},
) {
  function check(
    source: string,
    node: NonNullable<Parameters<typeof context.report>[0]["node"]>,
  ): void {
    if (
      // Staged by the Rust build for the supervisor (cli/botlake/src/adapters/native.ts) and the custody proof (cli/crates/custody/proof/native.ts) to load.
      source === "botlake-native.node" ||
      source.startsWith(".") ||
      source.startsWith("/") ||
      source.startsWith("node:") ||
      source === "bun" ||
      source.startsWith("bun:") ||
      builtins.has(source)
    )
      return;
    if (source.startsWith("#")) {
      const targets = packageTargets(source, aliases);
      if (targets === undefined)
        context.report({
          node,
          message: `Define ${source} as an exact alias in the nearest package.json imports; wildcard aliases are unsupported.`,
        });
      else for (const target of targets) check(target, node);
      return;
    }
    const parts = source.split("/");
    const name = source.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
    if (name !== undefined && !allowed.has(name))
      context.report({ node, message: `Declare ${name} in ${where}.` });
  }
  return {
    ImportDeclaration(node) {
      check(node.source.value, node);
    },
    ExportNamedDeclaration(node) {
      if (node.source !== null) check(node.source.value, node);
    },
    ExportAllDeclaration(node) {
      check(node.source.value, node);
    },
    TSImportEqualsDeclaration(node) {
      const reference = node.moduleReference;
      if (reference.type === "TSExternalModuleReference") {
        const source = specifier(reference.expression);
        if (source !== undefined) check(source, node);
      }
    },
    ImportExpression(node) {
      const source = specifier(node.source);
      if (source !== undefined) check(source, node);
    },
    CallExpression(node) {
      const arg = node.arguments[0];
      if (
        node.callee.type === "Identifier" &&
        node.callee.name === "require" &&
        arg !== undefined
      ) {
        const source = specifier(arg);
        if (source !== undefined) check(source, node);
      }
    },
  } satisfies Visitor;
}

/** Imports must be in the exact names the config passes: the supervisor's production manifest. */
const declaredImports = {
  meta: { schema: { type: "array", items: { type: "string" } } },
  create: (context) =>
    importsOutside(
      context,
      new Set(z.array(z.string()).parse(context.options)),
      "this package's production manifest",
      nearestManifest(context.filename).aliases,
    ),
} satisfies Rule;

/**
 * Imports, in tests and fixtures too, must be listed by the nearest package.json, not found by walking up
 * to a parent node_modules. Options name ambient modules a host provides instead of a package.
 */
const listedImports = {
  meta: { schema: { type: "array", items: { type: "string" } } },
  create(context) {
    const { names, aliases } = nearestManifest(context.filename);
    return importsOutside(
      context,
      new Set([...names, ...z.array(z.string()).parse(context.options)]),
      "the nearest package.json",
      aliases,
    );
  },
} satisfies Rule;

export default {
  meta: { name: "package-seam" },
  rules: { "declared-imports": declaredImports, "listed-imports": listedImports },
};
