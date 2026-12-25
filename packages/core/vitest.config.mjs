import { configDefaults, defineConfig } from "vitest/config";

const durableWrites = "test/first-generation.test.mjs";

// Keep the full transaction sequences under the default timeout without
// competing with other Core test files for durable filesystem operations.
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "core",
          exclude: [...configDefaults.exclude, durableWrites],
        },
      },
      {
        test: {
          name: "first-generation",
          include: [durableWrites],
          sequence: { groupOrder: 1 },
        },
      },
    ],
  },
});
