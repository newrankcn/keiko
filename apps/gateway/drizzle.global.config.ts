import { defineConfig } from 'drizzle-kit'

/** 只生成全局库的迁移源码；数据库连接和执行由 Gateway 管理。 */
export default defineConfig({
  dialect: 'sqlite',
  schema: './src/infrastructure/database/schema-global.ts',
  out: './drizzle/global',
  breakpoints: true,
  strict: true,
})
