import js from '@eslint/js'
import reactHooks from 'eslint-plugin-react-hooks'
import globals from 'globals'
import tseslint from 'typescript-eslint'

/**
 * 创建 Keiko 工作区统一 ESLint v9 Flat Config。
 * 聚焦语义正确性、类型导入规范与 React Hooks 规则，避免引入纯排版类噪音。
 * @returns ESLint Flat Config 数组
 */
export function createKeikoEslintConfig() {
  return [
    {
      ignores: [
        '**/node_modules/**',
        '**/dist/**',
        '**/coverage/**',
        '.keiko-release/**',
        'release/**',
        'native/**',
        'apps/desktop/**',
        'examples/**',
        'packages/protocol/src/extension/operation-schemas.ts',
      ],
    },
    js.configs.recommended,
    ...tseslint.configs.recommended,
    {
      rules: {
        // 路径、日志与协议校验刻意检测 \x00-\x1f 控制字符，不视为错误。
        'no-control-regex': 'off',
      },
    },
    {
      files: ['**/*.{ts,tsx,mts,cts}'],
      rules: {
        '@typescript-eslint/consistent-type-imports': [
          'error',
          {
            prefer: 'type-imports',
            fixStyle: 'separate-type-imports',
            disallowTypeAnnotations: false,
          },
        ],
        '@typescript-eslint/no-unused-vars': [
          'error',
          {
            argsIgnorePattern: '^_',
            varsIgnorePattern: '^_',
            caughtErrorsIgnorePattern: '^_',
          },
        ],
        '@typescript-eslint/no-explicit-any': 'off',
        '@typescript-eslint/no-empty-object-type': 'off',
      },
    },
    {
      files: ['**/*.{js,mjs,cjs}', 'apps/gateway/**/*.ts', 'packages/**/*.ts'],
      languageOptions: {
        globals: {
          ...globals.node,
        },
      },
    },
    {
      files: ['**/*.cjs'],
      languageOptions: {
        sourceType: 'commonjs',
        globals: {
          ...globals.node,
          ...globals.commonjs,
        },
      },
      rules: {
        '@typescript-eslint/no-require-imports': 'off',
        'no-redeclare': 'off',
      },
    },
    {
      files: ['apps/web/src/**/*.{ts,tsx}'],
      languageOptions: {
        globals: {
          ...globals.browser,
        },
      },
      plugins: {
        'react-hooks': reactHooks,
      },
      rules: {
        ...reactHooks.configs.recommended.rules,
      },
    },
  ]
}

export default createKeikoEslintConfig
