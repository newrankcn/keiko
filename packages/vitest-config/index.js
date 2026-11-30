/**
 * Keiko 工作区共享 Vitest 基础配置。
 * 测试文件独立存放于各子包 `tests/` 目录，避免污染 `src/` 与 npm 发布产物 `dist/`。
 */
export const baseVitestConfig = {
  test: {
    globals: true,
    environment: 'node',
    include: ['packages/*/tests/**/*.test.ts', 'apps/*/tests/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**', '.keiko-release/**', 'release/**'],
  },
}

export default baseVitestConfig
