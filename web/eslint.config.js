// ESLint flat config (v9), mirroring mobile/eslint.config.js so both halves of
// the TypeScript in this repo answer to the same rules.
//
// There is no eslint-config-expo here — that carries React Native rules this
// has no use for — so the base configs are assembled directly. Formatting is
// deliberately not linted: nothing in this repo runs Prettier, and a lint that
// argues about commas is a lint people learn to ignore.

import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';

export default tseslint.config(
  {
    ignores: ['dist/**', 'node_modules/**'],
  },

  js.configs.recommended,

  {
    // Type-aware linting, scoped to TypeScript. Slower than syntactic rules,
    // and the price of no-floating-promises — worth it for the same reason as
    // in /mobile: a dropped promise is a failure that never surfaces.
    //
    // Scoped rather than applied globally because these rules need a tsconfig
    // project, and this config file is not in one. Applied to every file they
    // fail to load at all.
    files: ['**/*.ts', '**/*.tsx'],
    extends: [...tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
      globals: globals.browser,
    },
    plugins: { 'react-hooks': reactHooks },
    rules: {
      ...reactHooks.configs.recommended.rules,

      // CLAUDE.md rule 1: TypeScript strict, no `any`. The compiler permits an
      // explicit `any` even under strict, so the lint is what enforces it.
      '@typescript-eslint/no-explicit-any': 'error',

      '@typescript-eslint/no-floating-promises': 'error',

      // Unused symbols are usually the residue of a half-finished change.
      // Leading underscore opts out, for signatures that must match a shape.
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],

      'no-console': ['warn', { allow: ['warn', 'error'] }],
    },
  },

  {
    // Config files run in Node, not in the browser.
    files: ['*.config.ts', '*.config.js'],
    languageOptions: { globals: globals.node },
  },

  {
    // Tests say `any` where modelling a fake properly would obscure what is
    // being asserted, and they log deliberately when a failure needs context.
    files: ['**/*.test.ts', '**/*.test.tsx'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      'no-console': 'off',
    },
  },
);
