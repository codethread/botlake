import type { RuleTester } from "oxlint/plugins-dev";

type Rule = Parameters<RuleTester["run"]>[1];

function forbiddenModule(source: string): boolean {
  return [
    "effect",
    "timers",
    "node:timers",
    "timers/promises",
    "node:timers/promises",
    "events",
    "node:events",
    "effect/ManagedRuntime",
  ].includes(source);
}

function zodModule(source: string): boolean {
  return source === "zod" || source.startsWith("zod/");
}

const noEffectRun = {
  create(context) {
    return {
      MemberExpression(node) {
        if (
          node.object.type === "Identifier" &&
          node.object.name === "Effect" &&
          !node.computed &&
          node.property.type === "Identifier" &&
          /^run(?:Promise|Fork|Sync|Callback)/u.test(node.property.name)
        )
          context.report({ node, message: "Only the Core bridge may run an Effect." });
      },
      VariableDeclarator(node) {
        if (
          node.init?.type !== "Identifier" ||
          node.init.name !== "Effect" ||
          node.id.type !== "ObjectPattern"
        )
          return;
        for (const property of node.id.properties) {
          if (
            property.type === "RestElement" ||
            (property.key.type === "Identifier" &&
              /^run(?:Promise|Fork|Sync|Callback)/u.test(property.key.name)) ||
            (property.key.type === "Literal" &&
              typeof property.key.value === "string" &&
              /^run(?:Promise|Fork|Sync|Callback)/u.test(property.key.value))
          )
            context.report({ node: property, message: "Only the Core bridge may run an Effect." });
        }
      },
    };
  },
} satisfies Rule;

const noZod = {
  create(context) {
    const message = "Use Effect Schema; Zod is reserved for the named ABI boundaries.";
    return {
      ImportDeclaration(node) {
        if (zodModule(node.source.value)) context.report({ node, message });
      },
      ExportNamedDeclaration(node) {
        if (node.source !== null && zodModule(node.source.value)) context.report({ node, message });
      },
      ExportAllDeclaration(node) {
        if (zodModule(node.source.value)) context.report({ node, message });
      },
      ImportExpression(node) {
        if (
          node.source.type === "Literal" &&
          typeof node.source.value === "string" &&
          zodModule(node.source.value)
        )
          context.report({ node, message });
      },
      CallExpression(node) {
        const arg = node.arguments[0];
        if (
          node.callee.type === "Identifier" &&
          node.callee.name === "require" &&
          arg?.type === "Literal" &&
          typeof arg.value === "string" &&
          zodModule(arg.value)
        )
          context.report({ node, message });
      },
    };
  },
} satisfies Rule;

const noForbiddenImports = {
  create(context) {
    const message = "Import Effect modules by path and keep runtime and timers at their boundary.";
    return {
      ImportDeclaration(node) {
        const source = node.source.value;
        if (forbiddenModule(source)) context.report({ node, message });
        if (source === "@botlake/core")
          for (const specifier of node.specifiers) {
            if (
              specifier.type === "ImportNamespaceSpecifier" ||
              (specifier.type === "ImportSpecifier" &&
                specifier.imported.type === "Identifier" &&
                ["runtimeExtension", "defineOp", "defineEvent"].includes(specifier.imported.name))
            )
              context.report({
                node: specifier,
                message:
                  "Use named Effect authoring imports, not the legacy Promise API or a Core namespace.",
              });
          }
      },
      ExportNamedDeclaration(node) {
        if (node.source !== null && forbiddenModule(node.source.value))
          context.report({ node, message });
        if (node.source?.value === "@botlake/core")
          for (const specifier of node.specifiers) {
            const name =
              specifier.local.type === "Identifier" ? specifier.local.name : specifier.local.value;
            if (["runtimeExtension", "defineOp", "defineEvent"].includes(name))
              context.report({
                node: specifier,
                message: "The Promise authoring API is for legacy files.",
              });
          }
      },
      ExportAllDeclaration(node) {
        if (forbiddenModule(node.source.value) || node.source.value === "@botlake/core")
          context.report({ node, message });
      },
      ImportExpression(node) {
        if (
          node.source.type === "Literal" &&
          typeof node.source.value === "string" &&
          forbiddenModule(node.source.value)
        )
          context.report({ node, message });
      },
      CallExpression(node) {
        const arg = node.arguments[0];
        if (
          node.callee.type === "Identifier" &&
          node.callee.name === "require" &&
          arg?.type === "Literal" &&
          typeof arg.value === "string" &&
          forbiddenModule(arg.value)
        )
          context.report({ node, message });
      },
    };
  },
} satisfies Rule;

export default {
  meta: { name: "lake-policy" },
  rules: {
    "no-effect-run": noEffectRun,
    "no-zod": noZod,
    "no-forbidden-imports": noForbiddenImports,
  },
};
