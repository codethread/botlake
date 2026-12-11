import { builtinModules } from "node:module";

import type { RuleTester } from "oxlint/plugins-dev";

type Rule = Parameters<RuleTester["run"]>[1];
type Visitor = ReturnType<NonNullable<Rule["create"]>>;
type Argument = Parameters<NonNullable<Visitor["CallExpression"]>>[0]["arguments"][number];
const builtins = new Set(builtinModules);

function specifier(node: Argument): string | undefined {
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0)
    return node.quasis[0]?.value.cooked ?? undefined;
  return undefined;
}

const declaredImports = {
  meta: { schema: { type: "array", items: { type: "string" } } },
  create(context) {
    const allowed = new Set(context.options);
    function check(
      source: string,
      node: NonNullable<Parameters<typeof context.report>[0]["node"]>,
    ): void {
      if (
        // The Rust build stages this exact addon for the supervisor to embed.
        source === "botlake-native.node" ||
        source.startsWith(".") ||
        source.startsWith("/") ||
        source.startsWith("node:") ||
        source === "bun" ||
        source.startsWith("bun:") ||
        builtins.has(source)
      )
        return;
      const parts = source.split("/");
      const name = source.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
      if (name !== undefined && !allowed.has(name))
        context.report({ node, message: `Declare ${name} in this package's production manifest.` });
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
    };
  },
} satisfies Rule;

export default { meta: { name: "package-seam" }, rules: { "declared-imports": declaredImports } };
