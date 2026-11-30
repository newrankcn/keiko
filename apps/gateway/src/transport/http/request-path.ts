import type { FastifyRequest } from 'fastify'

declare module 'fastify' {
  interface FastifyContextConfig {
    /** 不含部署前缀的已匹配路由模板，供鉴权、门禁及错误映射共用。 */
    gatewayRoutePath?: string
  }
}

/** 读取注册时保存的业务路由模板；未知路由保持 undefined，不按 URL 前缀推断公开权限。 */
export function gatewayRoutePath(request: FastifyRequest): string | undefined {
  return request.routeOptions.config.gatewayRoutePath ?? request.routeOptions.url
}
