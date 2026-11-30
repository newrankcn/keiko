import { defineConfig } from 'drizzle-kit'

/** 所有 Agent 共用迁移链，各自在所属 agent.sqlite 中记录执行进度。 */
export default defineConfig({
  dialect: 'sqlite',
  schema: './src/infrastructure/database/schema-agent.ts',
  out: './drizzle/agent',
  breakpoints: true,
  strict: true,
})
