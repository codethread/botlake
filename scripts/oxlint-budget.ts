import { relative, resolve } from "node:path";

import type { RuleTester } from "oxlint/plugins-dev";

type Rule = Parameters<RuleTester["run"]>[1];
type Visitor = ReturnType<NonNullable<Rule["create"]>>;
type Call = Parameters<NonNullable<Visitor["CallExpression"]>>[0];
type Expression = Call["callee"];
const root = resolve(import.meta.dirname, "..");
const registrations = ["test", "it", "describe"];
const hooks = ["beforeEach", "afterEach"];
const setters = new Set(["setTimeout", "setDefaultTimeout"]);

function chain(expression: Expression): { name: string; members: string[]; dynamic: boolean } {
  let node = expression;
  const members: string[] = [];
  let dynamic = false;
  while (node.type === "MemberExpression" || node.type === "CallExpression") {
    if (node.type === "CallExpression") node = node.callee;
    else {
      if (!node.computed && node.property.type === "Identifier")
        members.unshift(node.property.name);
      else if (
        node.computed &&
        node.property.type === "Literal" &&
        typeof node.property.value === "string"
      )
        members.unshift(node.property.value);
      else dynamic = true;
      node = node.object;
    }
  }
  return { name: node.type === "Identifier" ? node.name : "", members, dynamic };
}

const noMasking = {
  create(context) {
    const file = relative(root, context.filename).replaceAll("\\", "/");
    if (/^(tests\/blackbox|cli\/botlake\/test\/contract)\//u.test(file)) return {};
    const unit = /[._](test|spec)\.[cm]?[jt]sx?$/u.test(file);
    const unitSupport = file === "cli/botlake/test/supervisor-harness.ts";
    const tests = new Set(unit ? registrations : []);
    const eachHooks = new Set(unit ? hooks : []);
    const defaults = new Set(["setDefaultTimeout"]);
    const jestNames = new Set(["jest"]);
    const namespaces = new Set<string>();

    return {
      Program(program) {
        for (const declaration of program.body) {
          if (declaration.type !== "ImportDeclaration") continue;
          if ((unit || unitSupport) && /^(?:node:)?timers(?:\/|$)/u.test(declaration.source.value))
            context.report({
              node: declaration,
              message: "Unit tests cannot wait on real timers.",
            });
          if (
            (unit || unitSupport) &&
            declaration.source.value === "bun" &&
            declaration.importKind !== "type"
          ) {
            for (const specifier of declaration.specifiers) {
              if (specifier.type !== "ImportSpecifier" || specifier.importKind === "type") continue;
              const imported =
                specifier.imported.type === "Identifier"
                  ? specifier.imported.name
                  : specifier.imported.value;
              if (imported === "sleep" || imported === "sleepSync")
                context.report({
                  node: specifier,
                  message: "Unit tests cannot wait on real timers.",
                });
            }
          }
          if (declaration.source.value !== "bun:test") continue;
          for (const specifier of declaration.specifiers) {
            if (specifier.type === "ImportNamespaceSpecifier") namespaces.add(specifier.local.name);
            if (specifier.type !== "ImportSpecifier") continue;
            const imported =
              specifier.imported.type === "Identifier"
                ? specifier.imported.name
                : specifier.imported.value;
            if (registrations.includes(imported)) tests.add(specifier.local.name);
            if (hooks.includes(imported)) eachHooks.add(specifier.local.name);
            if (imported === "setDefaultTimeout") defaults.add(specifier.local.name);
            if (imported === "jest") jestNames.add(specifier.local.name);
          }
        }
      },
      VariableDeclarator(node) {
        if (node.init === null) return;
        const { name, members, dynamic } = chain(node.init);
        const fromTest = tests.has(name) || eachHooks.has(name) || defaults.has(name);
        const fromJest =
          jestNames.has(name) && (members.length === 0 || setters.has(members[0] ?? ""));
        const first = members[0] ?? "";
        const fromNamespace =
          namespaces.has(name) &&
          (dynamic ||
            members.length === 0 ||
            registrations.includes(first) ||
            hooks.includes(first) ||
            setters.has(first) ||
            (first === "jest" && (members.length === 1 || setters.has(members[1] ?? ""))));
        if (fromTest || fromJest || fromNamespace)
          context.report({
            node,
            message:
              "Use Bun test registrations and timeout setters directly, not through an alias.",
          });
      },
      CallExpression(node) {
        const { name, members, dynamic } = chain(node.callee);
        const directTest = tests.has(name);
        const directHook = eachHooks.has(name);
        const namespaceTest = namespaces.has(name) && registrations.includes(members[0] ?? "");
        const namespaceHook = namespaces.has(name) && hooks.includes(members[0] ?? "");
        const setter =
          defaults.has(name) ||
          ((jestNames.has(name) || namespaces.has(name)) && setters.has(members.at(-1) ?? ""));
        if (setter) {
          context.report({ node, message: "Kept units cannot change the default test timeout." });
          return;
        }
        if (!(directTest || directHook || namespaceTest || namespaceHook)) return;
        if (dynamic || node.arguments.some((arg) => arg.type === "SpreadElement")) {
          context.report({
            node,
            message: "Use a statically checkable test or hook registration.",
          });
          return;
        }
        const isHook = directHook || namespaceHook;
        const isFactory =
          node.callee.type === "MemberExpression" &&
          ["each", "skipIf", "todoIf"].includes(members.at(-1) ?? "");
        if (isFactory) return;
        const callback = node.arguments[isHook ? 0 : 1];
        if (
          node.arguments.length > (isHook ? 1 : 2) ||
          (callback !== undefined &&
            callback.type !== "ArrowFunctionExpression" &&
            callback.type !== "FunctionExpression")
        )
          context.report({
            node,
            message: "Kept units cannot set timeout, retry, repeats, or opaque options.",
          });
      },
    };
  },
} satisfies Rule;

export default { meta: { name: "unit-budget" }, rules: { "no-masking": noMasking } };
