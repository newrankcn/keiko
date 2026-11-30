import { defineConfig } from 'drizzle-kit'

/** 观测库独立生成迁移，不访问全局或 Agent 业务库。 */
export default defineConfig({
  dialect: 'sqlite',
  schema: './src/infrastructure/telemetry/storage-schema.ts',
  out: './drizzle/telemetry',
  breakpoints: true,
  strict: true,
})
