/**
 * @typedef {{type: string, value?: unknown}} Argument
 * @typedef {{arguments: Argument[]}} Call
 * @typedef {{report: (options: {node: Call, message: string}) => void}} RuleContext
 */

export default {
  meta: { name: "supervisor" },
  rules: {
    "named-effect-fn": {
      /** @param {RuleContext} context */
      create(context) {
        return {
          /** @param {Call} node */
          "CallExpression[callee.type=MemberExpression][callee.computed=false][callee.object.name=Effect][callee.property.name=fn]"(
            node,
          ) {
            const name = node.arguments.at(0);
            if (
              name?.type !== "Literal" ||
              typeof name.value !== "string" ||
              name.value.length === 0
            )
              context.report({
                node,
                message: 'Use Effect.fn("module.function") or Effect.fnUntraced.',
              });
          },
        };
      },
    },
  },
};
