import type { RuleTester } from "oxlint/plugins-dev";

type Rule = Parameters<RuleTester["run"]>[1];

const concurrency = {
  create(context) {
    return {
      CallExpression(node) {
        const callee = node.callee;
        if (
          callee.type !== "MemberExpression" ||
          callee.computed ||
          callee.object.type !== "Identifier" ||
          callee.object.name !== "Effect" ||
          callee.property.type !== "Identifier" ||
          callee.property.name !== "all"
        )
          return;
        const options = node.arguments[1];
        if (
          options?.type !== "ObjectExpression" ||
          !options.properties.some(
            (property) =>
              property.type === "Property" &&
              ((property.key.type === "Identifier" && property.key.name === "concurrency") ||
                (property.key.type === "Literal" && property.key.value === "concurrency")),
          )
        )
          context.report({ node, message: "Name the concurrency of Effect.all." });
      },
      Property(node) {
        if (
          ((node.key.type === "Identifier" && node.key.name === "concurrency") ||
            (node.key.type === "Literal" && node.key.value === "concurrency")) &&
          node.value.type === "Literal" &&
          node.value.value === "unbounded"
        )
          context.report({ node, message: "Name a bounded concurrency." });
      },
    };
  },
} satisfies Rule;

const takeSignal = {
  create(context) {
    return {
      CallExpression(node) {
        const callee = node.callee;
        if (
          callee.type !== "MemberExpression" ||
          callee.computed ||
          callee.object.type !== "Identifier" ||
          callee.object.name !== "Effect" ||
          callee.property.type !== "Identifier" ||
          callee.property.name !== "tryPromise"
        )
          return;
        const options = node.arguments[0];
        if (
          (options?.type === "ArrowFunctionExpression" || options?.type === "FunctionExpression") &&
          options.params.length === 0
        ) {
          context.report({
            node: options,
            message: "Take the AbortSignal passed to Effect.tryPromise.",
          });
          return;
        }
        if (options?.type !== "ObjectExpression") return;
        for (const property of options.properties) {
          if (
            property.type !== "Property" ||
            !(
              (property.key.type === "Identifier" && property.key.name === "try") ||
              (property.key.type === "Literal" && property.key.value === "try")
            )
          )
            continue;
          const callback = property.value;
          if (
            (callback.type === "ArrowFunctionExpression" ||
              callback.type === "FunctionExpression") &&
            callback.params.length === 0
          )
            context.report({
              node: callback,
              message: "Take the AbortSignal passed to Effect.tryPromise.",
            });
        }
      },
    };
  },
} satisfies Rule;

const deepEffectImport = {
  create(context) {
    return {
      ImportDeclaration(node) {
        const path = node.source.value;
        if (!path.startsWith("effect/")) return;
        const name = path.slice(path.lastIndexOf("/") + 1);
        const only = node.specifiers[0];
        if (
          node.specifiers.length !== 1 ||
          only?.type !== "ImportNamespaceSpecifier" ||
          only.local.name !== name
        )
          context.report({ node, message: `Write import * as ${name} from "${path}".` });
      },
    };
  },
} satisfies Rule;

const noEffectInstanceof = {
  create(context) {
    const modules = new Set<string>();
    return {
      ImportDeclaration(node) {
        if (node.source.value === "effect" || node.source.value.startsWith("effect/"))
          for (const specifier of node.specifiers) modules.add(specifier.local.name);
      },
      BinaryExpression(node) {
        if (
          node.operator !== "instanceof" ||
          node.right.type !== "MemberExpression" ||
          node.right.object.type !== "Identifier"
        )
          return;
        if (modules.has(node.right.object.name))
          context.report({
            node,
            message: "Use tagged errors or a guard instead of instanceof Effect values.",
          });
      },
    };
  },
} satisfies Rule;

export default {
  meta: { name: "lake-async" },
  rules: {
    concurrency,
    "take-signal": takeSignal,
    "deep-effect-import": deepEffectImport,
    "no-effect-instanceof": noEffectInstanceof,
  },
};
