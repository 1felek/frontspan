import { configDefaults, defineConfig } from "vitest/config";

const durableWrites = "test/first-generation.test.mjs";
const interruptions = "test/synthetic-transition.test.mjs";

// Keep the full transaction sequences under the default timeout without
// competing with other Core test files for durable filesystem operations.
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "core",
          exclude: [...configDefaults.exclude, durableWrites, interruptions],
        },
      },
      {
        test: {
          name: "first-generation",
          include: [durableWrites],
          sequence: { groupOrder: 1 },
        },
      },
      {
        test: {
          name: "synthetic-transition",
          include: [interruptions],
          sequence: { groupOrder: 2 },
        },
      },
    ],
  },
});
