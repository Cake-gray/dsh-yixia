/**
 * 记忆导出：Markdown（人读）、JSON（其他软件直接解析）、灰文（分层密文 + 字符映射）。
 *
 * 可移植性：
 *  - JSON 是解密后的稳定结构，字段见 docs/迁移到其他软件.md；
 *  - Markdown 适合直接阅读/粘贴；
 *  - 灰文需要对应的 key 文件才能还原，适合带密搬运。
 */

import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { keyId, seal, toHuiwen } from './crypto.js'
import { REDACTION_PLACEHOLDER as REDACTED } from './sensitive.js'
import { isoOf } from './text.js'
import { KIND_LABELS } from './search.js'

/** 公开字段（JSON 导出用）。 */
export function publicRow(row) {
  return {
    id: row.id,
    library: row.library,
    libraryId: row.libraryId,
    mode: row.mode,
    kind: row.kind,
    tags: row.tags,
    importance: row.importance,
    confidence: row.confidence ?? 3,
    pinned: row.pinned === true,
    muted: row.muted === true,
    reviewAt: row.reviewAt ? isoOf(row.reviewAt) : null,
    content: row.content,
    createdAt: isoOf(row.createdAt),
    updatedAt: isoOf(row.updatedAt),
    expiresAt: row.expiresAt ? isoOf(row.expiresAt) : null,
    hits: row.hits,
    attachments: (row.attachments ?? []).map((item) => ({ id: item.id, name: item.name, mime: item.mime, size: item.size, ...(item.data ? { dataBase64: item.data } : {}) })),
  }
}

/**
 * JSON 导出内容。
 * 注意：这是**明文**导出——写出去的 content 未经加密。includeContent=false 时只导出元数据。
 */
export function jsonPayload({ rows, libraries, now = Date.now(), includeContent = true }) {
  return JSON.stringify({
    format: 'dsh-memory-export',
    version: 2,
    exportedAt: isoOf(now),
    keyId: null,
    notice: '明文导出：content 未加密。需要密文搬运请用 huiwen 格式。',
    redacted: !includeContent,
    libraries: libraries.map((library) => ({
      name: library.name,
      mode: library.mode,
      description: library.description,
      encryptionLayers: library.encryptionLayers,
      aiEnabled: library.aiEnabled,
    })),
    count: rows.length,
    memories: rows.map((row) => (includeContent ? publicRow(row) : { ...publicRow(row), content: REDACTED })),
  }, null, 2)
}

const KIND_ORDER = ['preference', 'decision', 'lesson', 'todo', 'fact', 'event']

function kindRank(kind) {
  const index = KIND_ORDER.indexOf(kind)
  return index < 0 ? KIND_ORDER.length : index
}

/** Markdown 导出内容（明文）。includeContent=false 时正文替换为占位符。 */
export function markdownPayload({ rows, now = Date.now(), includeContent = true }) {
  const lines = ['# 长期记忆导出', '', `- 导出时间：${isoOf(now)}`, `- 条数：${rows.length}`, '- 注意：本文件是明文，未经加密。', ...(includeContent ? [] : ['- 正文已略去（includeContent=false）。']), '', '---', '']
  const byLibrary = new Map()
  for (const row of rows) {
    const key = row.library || '未命名库'
    if (!byLibrary.has(key)) byLibrary.set(key, [])
    byLibrary.get(key).push(row)
  }
  for (const [library, libraryRows] of byLibrary) {
    lines.push(`## 库：${library}`, '')
    const byKind = new Map()
    for (const row of libraryRows) {
      if (!byKind.has(row.kind)) byKind.set(row.kind, [])
      byKind.get(row.kind).push(row)
    }
    const kinds = [...byKind.keys()].sort((a, b) => kindRank(a) - kindRank(b))
    for (const kind of kinds) {
      lines.push(`### ${KIND_LABELS[kind] ?? kind}（${byKind.get(kind).length}）`, '')
      for (const row of byKind.get(kind)) {
        const tags = row.tags.length > 0 ? ` · #${row.tags.join(' #')}` : ''
        const mode = row.mode === 'production' ? '生产' : '日常'
        lines.push(`- **#${row.id}** [${mode}·${row.enc ? `加密${row.layers}层` : '明文'}${row.pinned ? '·置顶' : ''}] 重要度 ${row.importance}·置信 ${row.confidence ?? 3}${tags}`)
        const body = includeContent ? String(row.content) : REDACTED
        for (const textLine of body.split('\n')) lines.push(`  ${textLine}`)
        for (const item of row.attachments ?? []) lines.push(`  - 附件 #${item.id}：${item.name}（${item.mime}，${item.size} B）`)
        lines.push(`  <sub>创建 ${isoOf(row.createdAt) || '未知'} / 更新 ${isoOf(row.updatedAt) || '未知'} / 命中 ${row.hits} 次</sub>`, '')
      }
    }
  }
  return `${lines.join('\n')}\n`
}

/**
 * 灰文导出：每行一条 `灰文:` 密文，带少量明文元数据。
 * @param {{rows:Array<object>, master:Buffer, layerFor:(row:object)=>number, now?:number}} input
 */
export function huiwenPayload({ rows, master, layerFor, now = Date.now() }) {
  const header = [
    '# 忆匣 灰文导出 v1（格式 dsh-memory-export v2）',
    `# 时间：${isoOf(now)}`,
    `# 条数：${rows.length}`,
    `# keyId：${keyId(master)}`,
    '# 每行格式：灰文:<密文>  上一行是元数据 JSON',
    '',
  ]
  const lines = []
  let count = 0
  for (const row of rows) {
    const layers = layerFor(row)
    if (layers <= 0) continue
    const meta = {
      id: row.id,
      library: row.library,
      kind: row.kind,
      tags: row.tags,
      importance: row.importance,
      mode: row.mode,
      updatedAt: isoOf(row.updatedAt),
    }
    lines.push(JSON.stringify(meta), toHuiwen(seal(row.content, master, layers)))
    count += 1
  }
  return { content: `${header.join('\n')}${lines.join('\n')}\n`, count }
}

const FORMAT_EXT = { markdown: 'md', json: 'json', huiwen: 'huiwen' }

/**
 * 写导出文件。
 * @param {{dir:string, format:'markdown'|'json'|'huiwen', content:string, now?:number, prefix?:string}} input
 */
export function writeExportFile({ dir, format, content, now = Date.now(), prefix = 'memory' }) {
  mkdirSync(dir, { recursive: true })
  const stamp = new Date(now).toISOString().replace(/[:.]/gu, '-')
  const ext = FORMAT_EXT[format] ?? 'txt'
  const path = join(dir, `${prefix}-${stamp}.${ext}`)
  const temp = `${path}.tmp-${process.pid}`
  writeFileSync(temp, content, { encoding: 'utf8', mode: 0o600 })
  renameSync(temp, path)
  return { path, bytes: Buffer.byteLength(content, 'utf8') }
}
