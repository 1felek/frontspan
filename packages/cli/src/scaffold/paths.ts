export const templateFiles = [
  ".gitignore",
  "README.md",
  "package.json",
  "tsconfig.json",
  "next.config.ts",
  "app/layout.tsx",
  "app/page.tsx",
  "src/app/layout.tsx",
  "src/app/page.tsx",
] as const;

export type TemplateFile = (typeof templateFiles)[number];
export const configPath = "frontspan.config.json";
