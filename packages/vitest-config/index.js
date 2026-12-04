/**
 * Keiko 工作区共享 Vitest 基础配置。
 * 测试文件独立存放于各子包 `tests/` 目录，避免污染 `src/` 与 npm 发布产物 `dist/`。
 * `testTimeout` 放宽至 15 秒，覆盖包含真实 `scrypt` 派生或 HTTP 集成链路的用例在 CI 共享宿主机上的瞬时抖动。
 */
export const baseVitestConfig = {
  test: {
    globals: true,
    environment: 'node',
    testTimeout: 15_000,
    include: ['packages/*/tests/**/*.test.ts', 'apps/*/tests/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**', '.keiko-release/**', 'release/**'],
  },
}

export default baseVitestConfig
