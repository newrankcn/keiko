/** Drizzle Kit 的全局库入口；仅导出当前角色的表，避免生成跨库外键。 */
export { projects, automations, automationLogs, vaultItems, users, roles, userRoles } from './schema.js'
export { jobs, extensions, channelAccounts } from './storage-schema.js'
