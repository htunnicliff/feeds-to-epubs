import { defineConfig } from "vite-plus";

export default defineConfig({
  staged: {
    "*": "vp check --fix",
  },
  fmt: {
    ignorePatterns: ["pnpm-lock.yaml", "**/dist/**", "**/fixtures/**"],
  },
  lint: {
    ignorePatterns: ["**/dist/**", "**/fixtures/**", "**/node_modules/**"],
    options: { typeAware: true, typeCheck: true },
    plugins: ["typescript", "unicorn", "oxc", "import", "node", "promise"],
    jsPlugins: [{ name: "vite-plus", specifier: "vite-plus/oxlint-plugin" }],
    categories: { correctness: "error", suspicious: "warn" },
    rules: {
      "no-console": "error",
      "typescript/no-floating-promises": "error",
      "typescript/no-explicit-any": "error",
      "typescript/consistent-type-imports": "error",
      "vite-plus/prefer-vite-plus-imports": "error",
      "unicorn/no-array-sort": "off",
      "import/no-unassigned-import": "off",
      // SQLite rows and parsed JSON are asserted to their known shapes.
      "typescript/no-unsafe-type-assertion": "off",
    },
    overrides: [
      {
        // Pulumi resources are constructed for their side effects.
        files: ["infra/**"],
        rules: { "no-new": "off" },
      },
      {
        files: ["**/test/**", "**/*.test.ts"],
        rules: { "typescript/no-explicit-any": "off" },
      },
    ],
  },
  test: {
    include: ["packages/*/test/**/*.test.ts", "infra/test/**/*.test.ts"],
    pool: "forks",
    testTimeout: 15_000,
  },
  run: {
    cache: true,
    tasks: {
      // Builds fixture editions and validates them with W3C epubcheck.
      // Needs Java and EPUBCHECK_JAR (see .github/workflows/ci.yml).
      // Deploys with settings from 1Password (infra/op.env, #49). Needs the
      // 1Password CLI and Pulumi. `op run` pipes output to mask secrets, so
      // Pulumi can't prompt: review with deploy:preview, then deploy (which
      // passes --yes). Never cached: each run talks to the world.
      deploy: {
        command: "op run --env-file=op.env -- pulumi up --yes --stack prod",
        cwd: "infra",
        cache: false,
      },
      "deploy:preview": {
        command: "op run --env-file=op.env -- pulumi preview --stack prod",
        cwd: "infra",
        cache: false,
      },
      // Fails if a committed stack file holds secrets or private identifiers.
      "check:stack-config": {
        command: "vpx infra/scripts/check-stack-config.ts",
        cache: false,
      },
      // The Instagram source's Python (pyproject.toml): ruff format and lint,
      // then ty. Needs uv; `uv run --locked` syncs .venv from uv.lock first.
      "check:python": {
        command:
          "uv run --locked ruff format --check && uv run --locked ruff check && uv run --locked ty check",
        cache: false,
      },
      epubcheck: {
        command: "vpx packages/server/scripts/epubcheck.ts",
        cache: { env: ["EPUBCHECK_JAR"] },
      },
    },
  },
});
