/// <reference types="vite/client" />

/** Web 客户端构建环境；自动 Token 注入仅用于开发服务。 */
interface ImportMetaEnv {
  readonly VITE_KEIKO_GATEWAY_URL?: string
  readonly VITE_KEIKO_GATEWAY_TOKEN?: string
}

/** 与 Gateway 同次发布的构建版本，不维护独立扩展 API 编号。 */
declare const __KEIKO_VERSION__: string
