/** 返回环境对应的默认端口；省略环境时读取 KEIKO_ENV，环境合法性由宿主配置校验。 */
export function resolveDefaultGatewayPort(env: string | undefined = process.env.KEIKO_ENV): number {
  return env === 'development' ? 16370 : 16369
}
