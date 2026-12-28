import { runExtensionHost } from './extension-host.js'

// 打包态下 extension-modules 的虚拟 node:module 包装器会按 import.meta.url 回调此导出。
export { extensionCreateRequire } from '@keiko/extension-runtime'

runExtensionHost(process.argv[2] ?? '')
