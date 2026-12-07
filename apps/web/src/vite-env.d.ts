/// <reference types="vite/client" />

/** Web 客户端构建环境变量声明。 */
interface ImportMetaEnv {
  readonly VITE_KEIKO_GATEWAY_URL?: string
}

/** 与 Gateway 同次发布的构建版本，不维护独立扩展 API 编号。 */
declare const __KEIKO_VERSION__: string
