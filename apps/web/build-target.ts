/** Web 生产构建与终端回归测试共用的目标；esbuild 0.28 无法为 Safari 14.0 降级解构语法。 */
export const WEB_BUILD_TARGET = ['es2020', 'edge88', 'firefox78', 'chrome87', 'safari14.1']
