// ESLint 9+ flat config — covers the .mjs selftest and the .ts extension
// with Node globals. Official starter pattern: @eslint/js recommended +
// typescript-eslint recommended (non-type-aware; no tsconfig needed).
import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["node_modules/**", "__pycache__/**", "out/**"] },
  js.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: "module",
      globals: { ...globals.node },
    },
  },
  ...tseslint.configs.recommended,
);