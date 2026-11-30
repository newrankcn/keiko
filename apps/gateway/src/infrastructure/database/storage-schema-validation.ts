import type Database from 'better-sqlite3'
import { KeikoStorageError, STORAGE_ERROR_CODES } from '@keiko/protocol'

// 引号内的 NULL/TRUE/PRIMARY 等不能当作同名关键字，否则可能掩盖默认值或约束变化。
const KEYWORDS = new Set((
  'ABORT ACTION ADD AFTER ALL ALTER ANALYZE AND AS ASC ATTACH AUTOINCREMENT BEFORE BEGIN ' +
  'BETWEEN BY CASCADE CASE CAST CHECK COLLATE COLUMN COMMIT CONFLICT CONSTRAINT CREATE CROSS ' +
  'CURRENT CURRENT_DATE CURRENT_TIME CURRENT_TIMESTAMP DATABASE DEFAULT DEFERRABLE DEFERRED ' +
  'DELETE DESC DETACH DISTINCT DO DROP EACH ELSE END ESCAPE EXCEPT EXCLUDE EXCLUSIVE EXISTS ' +
  'EXPLAIN FAIL FILTER FIRST FOLLOWING FOR FOREIGN FROM FULL GENERATED GLOB GROUP GROUPS HAVING ' +
  'IF IGNORE IMMEDIATE IN INDEX INDEXED INITIALLY INNER INSERT INSTEAD INTERSECT INTO IS ISNULL ' +
  'JOIN KEY LAST LEFT LIKE LIMIT MATCH MATERIALIZED NATURAL NO NOT NOTHING NOTNULL NULL NULLS ' +
  'OF OFFSET ON OR ORDER OTHERS OUTER OVER PARTITION PLAN PRAGMA PRECEDING PRIMARY QUERY RAISE ' +
  'RANGE RECURSIVE REFERENCES REGEXP REINDEX RELEASE RENAME REPLACE RESTRICT RETURNING RIGHT ' +
  'ROLLBACK ROW ROWS SAVEPOINT SELECT SET TABLE TEMP TEMPORARY THEN TIES TO TRANSACTION TRIGGER ' +
  'UNBOUNDED UNION UNIQUE UPDATE USING VACUUM VALUES VIEW VIRTUAL WHEN WHERE WINDOW WITH WITHOUT ' +
  'TRUE FALSE'
).toLowerCase().split(' '))

/** 读取含迁移表在内的应用结构；只排除 SQLite 自身维护的内部对象。 */
export function readStorageSchema(db: Database.Database): ReadonlyMap<string, string> {
  const objects = db.prepare(`
    SELECT type, name, sql FROM sqlite_master WHERE substr(name, 1, 7) <> 'sqlite_'
  `).all() as Array<{ type: string; name: string; sql: string | null }>
  return new Map(objects.map((object) => [object.type + ':' + object.name, object.sql ?? '']))
}

/** 对照同一迁移链重放出的结构，拒绝未声明对象及约束漂移；不改写用户数据。 */
export function assertStorageSchema(db: Database.Database, expected: ReadonlyMap<string, string>): void {
  const actual = readStorageSchema(db)
  for (const [name, sql] of expected) {
    const actualSql = actual.get(name)
    if (!actualSql || JSON.stringify(canonicalSql(actualSql)) !== JSON.stringify(canonicalSql(sql))) {
      throw new KeikoStorageError(STORAGE_ERROR_CODES.STORAGE_CONSISTENCY_ERROR,
        'Storage object differs from its migration declaration: ' + name)
    }
  }
  for (const name of actual.keys()) {
    if (!expected.has(name)) {
      throw new KeikoStorageError(STORAGE_ERROR_CODES.STORAGE_CONSISTENCY_ERROR,
        'Storage contains an undeclared schema object: ' + name)
    }
  }
}

/** 只消除排版、关键字大小写和普通标识符引号差异；字面量、操作符及条件必须保留。 */
function canonicalSql(sql: string): string[] {
  const tokens: string[] = []
  const pattern = /\s+|--[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:\x22\x22|[^"])*"|\x60(?:\x60\x60|[^\x60])*\x60|\[[^\]]*\]|[A-Za-z_][A-Za-z0-9_$]*|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|[!<>=|]{1,2}|./gs
  for (const [token] of sql.matchAll(pattern)) {
    if (/^\s+$/.test(token) || token.startsWith('--') || token.startsWith('/*')) continue
    const first = token[0]!
    if (first === '"' || first === String.fromCharCode(96) || first === '[') {
      const name = token.slice(1, -1).replaceAll(first + first, first)
        .replace(/[A-Z]/g, (letter) => letter.toLowerCase())
      tokens.push((KEYWORDS.has(name) ? 'quoted:' : 'word:') + name)
    } else if (/^[A-Za-z_]/.test(first)) {
      tokens.push('word:' + token.toLowerCase())
    } else {
      tokens.push('raw:' + token)
    }
  }
  if (tokens.at(-1) === 'raw:;') tokens.pop()
  return tokens
}
