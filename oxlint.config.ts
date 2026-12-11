import { readFileSync } from "node:fs";

import { recommended, strict } from "@effect/tsgo/oxlint-presets";
import { defineConfig, type OxlintConfig } from "oxlint";
import { z } from "zod";

import { boundaryOverrides, pending } from "./tooling/effect-policy.ts";

const manifestSchema = z.object({
  name: z.string(),
  dependencies: z.record(z.string(), z.string()).optional(),
  peerDependencies: z.record(z.string(), z.string()).optional(),
  optionalDependencies: z.record(z.string(), z.string()).optional(),
});
const supervisorManifest = manifestSchema.parse(
  JSON.parse(readFileSync(new URL("cli/botlake/package.json", import.meta.url), "utf8")),
);
const supervisorOverride: NonNullable<OxlintConfig["overrides"]>[number] = {
  files: ["cli/botlake/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
  excludeFiles: [
    "cli/botlake/test/**",
    "**/*.{test,spec}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}",
    "**/*_{test,spec}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}",
  ],
  rules: {
    "package-seam/declared-imports": [
      "error",
      supervisorManifest.name,
      ...Object.keys(supervisorManifest.dependencies ?? {}),
      ...Object.keys(supervisorManifest.peerDependencies ?? {}),
      ...Object.keys(supervisorManifest.optionalDependencies ?? {}),
    ],
  },
};

const ambientModuleOverride: NonNullable<OxlintConfig["overrides"]>[number] = {
  files: ["plugins/mail/claude.ts"],
  // Claude's hook engine provides this ambient module, not the npm registry.
  rules: { "package-seam/listed-imports": ["error", "claude-code"] },
};

const runtimeModules = [
  "node:*",
  "!node:path",
  "bun",
  "bun:*",
  "assert",
  "buffer",
  "child_process",
  "crypto",
  "dgram",
  "dns",
  "events",
  "fs",
  "http",
  "http2",
  "https",
  "module",
  "net",
  "os",
  "perf_hooks",
  "process",
  "readline",
  "timers",
  "tls",
  "tty",
  "url",
  "util",
  "v8",
  "vm",
  "worker_threads",
  "zlib",
];
const runtimeMessage =
  "Runtime APIs belong in adapters; take them through a port or an Effect service (Clock for time).";
const runtimeGlobals = [
  "error",
  ...[
    "process",
    "Bun",
    "performance",
    "crypto",
    "fetch",
    "setTimeout",
    "setInterval",
    "setImmediate",
    "clearTimeout",
    "clearInterval",
  ].map((name) => ({ name, message: runtimeMessage })),
  { name: "Date", message: "Take time from Effect's Clock so it follows the test clock." },
] satisfies NonNullable<OxlintConfig["rules"]>["no-restricted-globals"];
const basePlugins = [
  "eslint",
  "typescript",
  "unicorn",
  "oxc",
  "import",
  "promise",
] satisfies NonNullable<OxlintConfig["plugins"]>;

const adminImportPatterns = [
  "**/application/*",
  "!**/application/evaluation.ts",
  "**/adapters/*",
  "!**/adapters/filesystem.ts",
  "!**/adapters/jobs.ts",
  "!**/adapters/native.ts",
];
const adminImportMessage =
  "Admin commands do not import the supervisor graph; main loads start.ts lazily.";

const baseline = {
  plugins: basePlugins,
  options: {
    typeAware: true,
    reportUnusedDisableDirectives: "error",
  },
  categories: {
    correctness: "error",
    suspicious: "error",
    pedantic: "error",
    perf: "error",
  },
  rules: {
    "typescript/no-unnecessary-condition": [
      "error",
      { allowConstantLoopConditions: "only-allowed-literals" },
    ],
    eqeqeq: ["error", "always"],
    "typescript/consistent-type-imports": "error",
    "typescript/no-explicit-any": "error",
    "typescript/no-non-null-assertion": "error",
    "typescript/no-floating-promises": "error",
    "typescript/no-misused-promises": "error",
    "typescript/no-unsafe-assignment": "error",
    "typescript/no-unsafe-argument": "error",
    "typescript/no-unsafe-call": "error",
    "typescript/no-unsafe-member-access": "error",
    "typescript/no-unsafe-return": "error",
    "typescript/no-unsafe-type-assertion": "error",
    "typescript/no-unnecessary-type-assertion": "error",
    "typescript/only-throw-error": "error",
    "typescript/restrict-plus-operands": "error",
    "typescript/restrict-template-expressions": "error",
    "typescript/strict-boolean-expressions": [
      "error",
      {
        allowString: false,
        allowNumber: false,
        allowNullableObject: false,
      },
    ],
    "typescript/switch-exhaustiveness-check": "error",
    "typescript/prefer-nullish-coalescing": "error",
    "typescript/prefer-optional-chain": "error",
    "typescript/prefer-readonly-parameter-types": "off",
    "eslint/no-await-in-loop": "off",
    "oxc/no-map-spread": "off",
    "eslint/no-inner-declarations": "off",
    "eslint/max-lines-per-function": "off",
    "unicorn/consistent-function-scoping": "off",
    "typescript/consistent-return": "off",
    "eslint/require-await": "off",
    "typescript/require-await": "off",
    "eslint/no-negated-condition": "off",
    "unicorn/no-negated-condition": "off",
    "unicorn/require-post-message-target-origin": "off",
    "promise/always-return": "off",
    "eslint/max-lines": "off",
    // Our rules require one import per Effect module, so the count punishes the enforced style.
    "import/max-dependencies": "off",
  },
  ignorePatterns: ["node_modules/", "dist/", "out/", "coverage/"],
  overrides: [
    {
      files: ["extensions/*/src/**/*.{ts,mts,cts,js,mjs,cjs}"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            patterns: [
              {
                group: ["../../**"],
                message:
                  "Use a declared package dependency and its public exports, not a relative import across package boundaries.",
              },
            ],
          },
        ],
      },
    },
    {
      files: ["packages/core/src/**/*.{ts,mts,cts,js,mjs,cjs}"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            patterns: [
              {
                group: ["../../**"],
                message:
                  "Use a declared package dependency and its public exports, not a relative import across package boundaries.",
              },
              {
                group: ["@botlake/extension-*", "@botlake/identity"],
                message:
                  "Core must not depend on extensions or native plugins. Load explicitly selected extensions through workspace configuration.",
              },
            ],
          },
        ],
      },
    },
    {
      files: ["plugins/*/*.{ts,tsx,mts,cts,js,mjs,cjs}"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            patterns: [
              {
                group: ["../**"],
                message:
                  "Use a declared package dependency and its public exports, not a relative import across package boundaries.",
              },
            ],
          },
        ],
      },
    },
    {
      files: ["cli/botlake/src/domain/**/*.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            patterns: [
              {
                group: ["**/ports/*", "**/application/*", "**/adapters/*", "**/entrypoints/*"],
                message: "The domain is pure: it imports only the domain.",
              },
              {
                group: runtimeModules,
                message:
                  "Runtime APIs belong in adapters; take them through a port or an Effect service.",
              },
            ],
          },
        ],
        "no-restricted-globals": runtimeGlobals,
      },
    },
    {
      files: ["cli/botlake/src/ports/*.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            patterns: [
              {
                group: ["**/application/*", "**/adapters/*", "**/entrypoints/*"],
                message: "Ports depend only on the domain.",
              },
              {
                group: runtimeModules,
                message:
                  "Runtime APIs belong in adapters; take them through a port or an Effect service.",
              },
            ],
          },
        ],
        "no-restricted-globals": runtimeGlobals,
      },
    },
    {
      files: ["cli/botlake/src/application/*.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            patterns: [
              {
                group: ["**/adapters/*", "**/entrypoints/*"],
                message: "The application reaches adapters only through ports.",
              },
              {
                group: runtimeModules,
                message:
                  "Runtime APIs belong in adapters; take them through a port or an Effect service.",
              },
            ],
          },
        ],
        "no-restricted-globals": runtimeGlobals,
      },
    },
    {
      files: ["cli/botlake/src/adapters/*.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            patterns: [
              {
                group: ["**/application/*", "**/entrypoints/*"],
                message: "Adapters implement ports; they do not import the application.",
              },
            ],
          },
        ],
      },
    },
    {
      files: ["cli/botlake/src/entrypoints/*.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            patterns: [
              { group: ["**/start.ts", ...adminImportPatterns], message: adminImportMessage },
            ],
          },
        ],
      },
    },
    {
      // The one lazy edge into the supervisor graph: `botlake start` imports ./start.ts on demand.
      files: ["cli/botlake/src/entrypoints/cli.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          { patterns: [{ group: adminImportPatterns, message: adminImportMessage }] },
        ],
      },
    },
    {
      files: ["cli/botlake/src/entrypoints/start.ts"],
      rules: {
        "no-restricted-imports": "off",
      },
    },
    {
      // XState's setup<> takes positional generics whose "none" is {}; never or Record<string, never> change its types.
      files: ["cli/botlake/src/domain/lake/member.ts"],
      rules: {
        "typescript/no-generated-empty-object-type": "off",
      },
    },
  ],
} satisfies OxlintConfig;

const authors = [
  "packages/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}",
  "extensions/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}",
  "plugins/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}",
  ".botlake/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}",
];
const support = [
  "**/{test,tests,fixtures}/**",
  "**/*.{test,spec}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}",
  "**/*_{test,spec}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}",
];
const message =
  "Use Effect composition instead of raw Promise, timer or unmanaged fiber operations.";
const properties = [
  ...["all", "allSettled", "any", "race", "reject", "resolve", "withResolvers"].map((property) => ({
    object: "Promise",
    property,
    message,
  })),
  ...["forkChild", "forkIn", "forkScoped", "forkDetach"].map((property) => ({
    object: "Effect",
    property,
    message: "Own background work in a scoped FiberSet.",
  })),
  ...["promise", "callback", "uninterruptible", "uninterruptibleMask"].map((property) => ({
    object: "Effect",
    property,
    message,
  })),
  {
    object: "Stream",
    property: "fromAsyncIterable",
    message:
      "Stream.fromAsyncIterable can wait on close before aborting; use an interruption-safe boundary.",
  },
  { object: "Bun", property: "sleep", message },
  { object: "Bun", property: "sleepSync", message },
  { object: "AbortSignal", property: "timeout", message },
];
const globals = [
  "AbortController",
  "setTimeout",
  "setInterval",
  "setImmediate",
  "clearTimeout",
  "clearInterval",
  "queueMicrotask",
  "globalThis",
].map((name) => ({ name, message }));
globals.push({ name: "console", message: "Use Effect.log and its siblings." });

export default defineConfig({
  extends: [baseline, recommended],
  plugins: [...basePlugins, ...(recommended.plugins ?? [])],
  jsPlugins: [
    "./scripts/oxlint-supervisor.mjs",
    "./scripts/oxlint-effect.ts",
    "./scripts/oxlint-budget.ts",
    "./scripts/oxlint-policy.ts",
    "./scripts/oxlint-package.ts",
  ],
  rules: {
    "effecttsgo/unstable-api-usage": "error",
    "effecttsgo/any-unknown-in-error-context": "off",
    "effecttsgo/effect-try-without-catch": "off",
    "effecttsgo/strict-effect-provide": "off",
    "effecttsgo/unsafe-effect-type-assertion": "off",
    "unit-budget/no-masking": "error",
    // Applies to every authored file, tests and fixtures included.
    "package-seam/listed-imports": "error",
  },
  overrides: [
    supervisorOverride,
    ambientModuleOverride,
    {
      files: [
        "**/*.{test,spec}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}",
        "**/*_{test,spec}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}",
        "cli/botlake/test/supervisor-harness.ts",
      ],
      excludeFiles: ["tests/blackbox/**", "cli/botlake/test/contract/**"],
      rules: {
        "no-restricted-globals": [
          "error",
          ...["setTimeout", "setInterval", "setImmediate"].map((name) => ({
            name,
            message: "Unit tests cannot wait on real timers.",
          })),
        ],
        "no-restricted-properties": [
          "error",
          ...["sleep", "sleepSync"].map((property) => ({
            object: "Bun",
            property,
            message: "Unit tests cannot wait on real timers.",
          })),
        ],
      },
    },
    {
      files: [
        "cli/botlake/src/domain/**/*.ts",
        "cli/botlake/src/ports/*.ts",
        "cli/botlake/src/application/*.ts",
      ],
      rules: { "no-restricted-globals": runtimeGlobals },
    },
    {
      files: authors,
      excludeFiles: [...support, ...pending],
      rules: {
        ...strict.rules,
        "effecttsgo/async-function": "error",
        "effecttsgo/new-promise": "error",
        "effecttsgo/global-date": "error",
        "lake-async/deep-effect-import": "error",
        "lake-async/no-effect-instanceof": "error",
        "lake-async/concurrency": "error",
        "lake-async/take-signal": "error",
        "lake-policy/no-zod": "error",
        "lake-policy/no-effect-run": "error",
        "lake-policy/no-forbidden-imports": "error",
        "no-restricted-properties": ["error", ...properties],
        "no-restricted-globals": ["error", ...globals],
      },
    },
    ...boundaryOverrides,
    {
      files: ["cli/botlake/src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
      excludeFiles: support,
      rules: { "lake-policy/no-zod": "error" },
    },
    {
      files: ["cli/botlake/src/{application,adapters,entrypoints}/**"],
      rules: { "effecttsgo/effect-fn-opportunity": "error", "supervisor/named-effect-fn": "error" },
    },
    {
      files: ["cli/botlake/src/adapters/**", "cli/botlake/src/entrypoints/**"],
      rules: { "effecttsgo/unstable-api-usage": "off" },
    },
  ],
});
