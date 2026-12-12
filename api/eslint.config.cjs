// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

// ESLint 9 flat config — 1:1 translation of the retired .eslintrc.cjs
// (same rules, same ignores, same test-file overrides; see that file's
// history for the rationale of each block). via FlatCompat until the
// extends chain is inlined.
const { FlatCompat } = require('@eslint/eslintrc');
const js = require('@eslint/js');
const globals = require('globals');

const compat = new FlatCompat({
  baseDirectory: __dirname,
  recommendedConfig: js.configs.recommended,
});

const rules = {
  '@typescript-eslint/explicit-function-return-type': 'off',
  // Proibir 'any' em código de produção (permitir apenas em testes)
  '@typescript-eslint/no-explicit-any': 'error',
  // Proibir 'as unknown as' (type assertions perigosas)
  '@typescript-eslint/no-unsafe-assignment': 'error',
  '@typescript-eslint/no-unsafe-member-access': 'error',
  '@typescript-eslint/no-unsafe-call': 'error',
  '@typescript-eslint/no-unsafe-return': 'error',
  // ── PROIBIÇÃO EXPLÍCITA DE CASTS INSEGUROS ──
  // O cast `(x as unknown) as Y` (ou `x as unknown as Y`) é o padrão usado
  // para "esconder" violações de tipo. Estado-da-arte: zero tolerância.
  // Use type guards, branded types ou union types em vez disso.
  'no-restricted-syntax': [
    'error',
    {
      // AST: TSAsExpression cuja expressão interna é OUTRA TSAsExpression
      // para `unknown` — captura `x as unknown as Y` em qualquer formação.
      selector:
        "TSAsExpression[typeAnnotation.type!='TSUnknownKeyword'] > TSAsExpression[typeAnnotation.type='TSUnknownKeyword']",
      message:
        'Cast duplo via `as unknown as` é proibido. Use type guards (`if (typeof x === ...)`), branded types, union types, ou o helper `narrowAs<T>` em `@/utils/type-guards`.',
    },
    {
      // Captura `x as never as Y` (laundering equivalente: `never` é o
      // bottom type, qualquer cast a partir de `never` "passa" por TS,
      // mas é semanticamente o mesmo padrão de fuga que `unknown`).
      selector:
        "TSAsExpression[typeAnnotation.type!='TSNeverKeyword'] > TSAsExpression[typeAnnotation.type='TSNeverKeyword']",
      message:
        'Cast duplo via `as never as` é proibido. Padrão equivalente a `as unknown as` — use type guards ou `narrowAs<T>`.',
    },
    {
      // Captura `x as any` direto.
      selector: "TSAsExpression[typeAnnotation.type='TSAnyKeyword']",
      message:
        'Cast para `any` é proibido. Use `unknown` + type guard, ou tipe explicitamente o valor.',
    },
  ],
  '@typescript-eslint/no-unused-vars': [
    'warn',
    {
      argsIgnorePattern: '^_',
      varsIgnorePattern: '^_',
    },
  ],
  '@typescript-eslint/require-await': 'off',
  '@typescript-eslint/ban-ts-comment': 'off',
  'no-useless-escape': 'off',
  'prefer-const': 'off',
  'no-control-regex': 'off',
  // Rules that entered `eslint:recommended` only in v9 (no-existent under the
  // eslint 8 recommended set this config was calibrated against). Disabling
  // keeps the migration parity-first (the 0/0 baseline gate stays meaningful);
  // enabling them deliberately is a follow-up debt item, gated by the same
  // zero-new ratchet.
  'preserve-caught-error': 'off',
  'no-unassigned-vars': 'off',
  // Formatação e espaçamento
  'no-multiple-empty-lines': ['error', { max: 2, maxEOF: 1, maxBOF: 0 }],
  'padded-blocks': ['error', 'never'],
  'lines-between-class-members': ['error', 'always', { exceptAfterSingleLine: true }],
  'object-curly-spacing': ['error', 'always'],
  'array-bracket-spacing': ['error', 'never'],
  'comma-spacing': ['error', { before: false, after: true }],
  'key-spacing': ['error', { beforeColon: false, afterColon: true }],
  'space-before-blocks': ['error', 'always'],
  'space-before-function-paren': [
    'error',
    { anonymous: 'always', named: 'never', asyncArrow: 'always' },
  ],
  'space-in-parens': ['error', 'never'],
  'space-infix-ops': 'error',
  'space-unary-ops': ['error', { words: true, nonwords: false }],
};

module.exports = [
  {
    ignores: [
      'dist/',
      'coverage/',
      'node_modules/',
      'src/generated/**',
      'vitest.config.ts',
      'vitest.integration.config.ts',
      'vitest.unit.config.ts',
      'src/tests/*.test.ts',
      'src/tests/**/*.ts',
      '**/*.test.ts',
      '**/*.spec.ts',
      '**/__tests__/**',
    ],
  },
  ...compat.extends('eslint:recommended', 'plugin:@typescript-eslint/recommended').map((config) => ({
    ...config,
    languageOptions: {
      ...config.languageOptions,
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: {
        ...globals.node,
      },
      parserOptions: {
        ...(config.languageOptions?.parserOptions ?? {}),
        project: ['./tsconfig.json'],
        tsconfigRootDir: __dirname,
      },
    },
    rules: {
      ...(config.rules ?? {}),
      ...rules,
    },
  })),
  {
    files: ['tests/**/*.{ts,tsx}', '**/*.test.ts', '**/*.test.tsx', '**/__tests__/**/*.ts'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: {
        ...globals.node,
      },
    },
    rules: {
      '@typescript-eslint/no-empty-function': 'off',
      // Permitir 'any' apenas em arquivos de teste (para facilitar mocks)
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
    },
  },
  // R1-04: size and complexity limits for new code (the existing excess is held by the architecture ratchet test)
  ...require('./eslint-ratchet.config.cjs'),
];
