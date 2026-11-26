// ESLint flat config。
//
// 只对 TypeScript 源码开启类型感知的严格规则；仓库根目录的配置文件
// （本文件、vitest.config.ts）没有对应的 tsconfig 项目，关掉类型感知。
// poc/、docs/、specs/ 不归 TypeScript 侧管辖，整体忽略。
import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/coverage/**",
      "**/node_modules/**",
      "poc/**",
      "docs/**",
      "specs/**",
      "dist/**",
    ],
  },
  {
    files: ["**/*.{js,mjs,cjs}"],
    ...js.configs.recommended,
    languageOptions: {
      globals: { ...globals.node },
    },
  },
  {
    files: ["**/*.ts"],
    extends: [
      ...tseslint.configs.strictTypeChecked,
      ...tseslint.configs.stylisticTypeChecked,
    ],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
      globals: { ...globals.node },
    },
  },
  {
    // 没有 tsconfig 覆盖的 JS 配置与 TS 配置文件：不做类型感知检查
    files: ["**/*.config.{js,mjs,cjs,ts}", "eslint.config.js"],
    extends: [tseslint.configs.disableTypeChecked],
  },
);
