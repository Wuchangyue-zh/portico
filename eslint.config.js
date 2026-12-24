// ESLint flat config。
//
// 只对 TypeScript 源码开启类型感知的严格规则；仓库根目录的配置文件
// （本文件、vitest.config.ts）没有对应的 tsconfig 项目，关掉类型感知。
// docs/、specs/、tools/ 不归 TypeScript 侧管辖，整体忽略。
// （poc/ 已在迁移第 6 步删除；它当年的忽略项一并移除。）
import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/coverage/**",
      "**/node_modules/**",
      "docs/**",
      "specs/**",
      "tools/**",
      "dist/**",
      // 本地临时脚本目录（.gitignore 里的 .tmp-*，不进仓库）
      ".tmp-*/**",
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
    rules: {
      // 契约的字段名是 snake_case 线格式（capability_id、code_mode……），
      // 与 Python 版的 dict 访问一一对应，评审时要能左右对照。
      // 对索引签名类型放宽为允许中括号访问，不强制改写点号。
      "@typescript-eslint/dot-notation": [
        "error",
        { allowIndexSignaturePropertyAccess: true },
      ],
    },
  },
  {
    // 没有 tsconfig 覆盖的 JS 配置与 TS 配置文件：不做类型感知检查
    files: ["**/*.config.{js,mjs,cjs,ts}", "eslint.config.js"],
    extends: [tseslint.configs.disableTypeChecked],
  },
);
