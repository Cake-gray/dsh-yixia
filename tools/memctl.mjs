#!/usr/bin/env node
/**
 * memctl —— 不依赖 DSH 的独立记忆库工具（PC / Termux / 其他 Node 环境）。
 *
 * 依赖：Node >= 22.13（内置 node:sqlite）。
 * 用法：
 *   node tools/memctl.mjs info   --db memory.sqlite --key memory.key
 *   node tools/memctl.mjs libs   --db ... --key ...
 *   node tools/memctl.mjs export --db ... --key ... --format json|markdown|huiwen --out out.json [--library 日常]
 *   node tools/memctl.mjs import --db ... --key ... --file export.json
 *   node tools/memctl.mjs decode --key ... --file memory.huiwen --out plain.json
 *   node tools/memctl.mjs check  --db ... --key ...
 *   node tools/memctl.mjs backup --db ... --key ... --dir backup-dir
 *   node tools/memctl.mjs health --db ... --key ...
 *
 * 说明：加密记忆需要与数据库配套的 key 文件；导出的 JSON/Markdown 是解密后的内容，
 * 方便迁移到其他软件；灰文（huiwen）是密文 + 字符映射，需要 key 才能还原。
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { MemoryStore } from '../lib/store.js'
import { loadOrCreateKey, open as openSealed, fromHuiwen } from '../lib/crypto.js'
import { huiwenPayload, jsonPayload, markdownPayload, writeExportFile } from '../lib/export.js'
import { buildHealthReport } from '../lib/health.js'
import { describeFindings, scanSensitive } from '../lib/sensitive.js'

function argsOf(argv) {
  const out = {}
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index]
    if (!item.startsWith('--')) continue
    const key = item.slice(2)
    const value = argv[index + 1] !== undefined && !argv[index + 1].startsWith('--') ? argv[++index] : 'true'
    out[key] = value
  }
  return out
}

function openStore(args, { readOnly = false } = {}) {
  const db = resolve(args.db ?? 'memory.sqlite')
  const key = resolve(args.key ?? 'memory.key')
  return new MemoryStore(db, {
    encryption: true,
    keyPath: key,
    layersFor: (mode, override) => (override >= 1 && override <= 16 ? override : mode === 'production' ? 10 : 2),
    libraryLimit: () => 1000,
    defaultNames: { daily: '日常', production: '生产' },
    readOnly,
  }).open()
}

function print(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}

const [command = 'info', ...rest] = process.argv.slice(2)
const args = argsOf(rest)

if (command === 'check') {
  const store = openStore(args, { readOnly: true })
  print({ file: store.file, integrity: store.integrity(), schemaVersion: store.schemaVersion, platform: process.platform, node: process.version })
  store.close()
} else if (command === 'backup') {
  const store = openStore(args)
  print(store.backupTo(args.dir ? resolve(args.dir) : resolve('.')))
  store.close()
} else if (command === 'info') {
  const store = openStore(args, { readOnly: true })
  print({ file: store.file, schemaVersion: store.schemaVersion, libraries: store.libraries(), stats: store.stats() })
  store.close()
} else if (command === 'libs') {
  const store = openStore(args)
  print(store.libraries())
  store.close()
} else if (command === 'export') {
  const store = openStore(args, { readOnly: true })
  const libraries = args.library ? [store.getLibrary(args.library)].filter(Boolean) : store.libraries()
  const rows = store.exportRows(Date.now(), libraries.map((library) => library.id))
  const now = Date.now()
  const format = args.format ?? 'json'
  let content
  let count = rows.length
  if (format === 'huiwen') {
    const master = loadOrCreateKey(resolve(args.key ?? 'memory.key'), { create: false })
    const payload = huiwenPayload({ rows, master, layerFor: (row) => (row.libraryEncryptionLayers >= 1 ? row.libraryEncryptionLayers : row.libraryMode === 'production' ? 10 : 2), now })
    content = payload.content
    count = payload.count
  } else if (format === 'markdown') {
    content = markdownPayload({ rows, now })
  } else {
    content = jsonPayload({ rows, libraries, now })
  }
  if (args.out) {
    const target = resolve(args.out)
    mkdirSync(dirname(target), { recursive: true })
    const temp = `${target}.tmp-${process.pid}`
    writeFileSync(temp, content, { encoding: 'utf8', mode: 0o600 })
    renameSync(temp, target)
    print({ path: target, count, format, plaintext: format !== 'huiwen' })
  } else {
    const written = writeExportFile({ dir: process.cwd(), format, content, now })
    print({ path: written.path, count, format, plaintext: format !== 'huiwen' })
  }
  store.close()
} else if (command === 'import') {
  const store = openStore(args)
  if (!args.file) throw new Error('import 需要 --file <json>')
  const payload = JSON.parse(readFileSync(resolve(args.file), 'utf8'))
  if (!Array.isArray(payload.memories)) throw new Error('不是 dsh-memory-export JSON')
  for (const library of payload.libraries ?? []) {
    if (store.getLibrary(library.name) === null) {
      store.createLibrary({ name: library.name, mode: library.mode ?? 'daily', description: library.description ?? '', encryptionLayers: library.encryptionLayers ?? 0, aiEnabled: library.aiEnabled !== false })
    }
  }
  let imported = 0
  const sensitiveHits = []
  store.withTransaction(() => {
    for (const memory of payload.memories) {
      const target = memory.library && store.getLibrary(memory.library) ? store.getLibrary(memory.library) : store.defaultLibrary(memory.mode === 'production' ? 'production' : 'daily')
      if (target === null) continue
      store.save({
        content: String(memory.content ?? ''),
        kind: memory.kind ?? 'fact',
        tags: Array.isArray(memory.tags) ? memory.tags : [],
        importance: memory.importance ?? 3,
        confidence: memory.confidence ?? 3,
        pinned: memory.pinned === true,
        muted: memory.muted === true,
        reviewAt: memory.reviewAt ? Date.parse(memory.reviewAt) : null,
        expiresAt: memory.expiresAt ? Date.parse(memory.expiresAt) : null,
        libraryId: target.id,
        mode: target.mode,
        dedupe: false,
        source: 'import',
      })
      imported += 1
      const scan = scanSensitive(memory.content)
      if (!scan.clean) sensitiveHits.push({ index: imported, findings: describeFindings(scan) })
    }
  })
  print({ imported, total: store.count(), ...(sensitiveHits.length > 0 ? { sensitiveHits, sensitiveNote: '导入不拦截（否则无法恢复旧备份），但上面这些条目含疑似敏感信息，请自行核对。' } : {}) })
  store.close()
} else if (command === 'health') {
  const store = openStore(args, { readOnly: true })
  const libraries = store.libraries()
  const rows = store.exportRows(Date.now(), libraries.map((library) => library.id))
  print(buildHealthReport({ rows }))
  store.close()
} else if (command === 'decode') {
  if (!args.file) throw new Error('decode 需要 --file <huiwen>')
  const key = loadOrCreateKey(resolve(args.key ?? 'memory.key'), { create: false })
  const text = readFileSync(resolve(args.file), 'utf8')
  const out = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('灰文:')) continue
    const envelope = fromHuiwen(trimmed)
    out.push(openSealed(envelope, key))
  }
  const payload = { decodedAt: new Date().toISOString(), count: out.length, contents: out }
  if (args.out) writeFileSync(resolve(args.out), JSON.stringify(payload, null, 2) + '\n', 'utf8')
  else print(payload)
} else {
  console.error(`未知命令：${command}\n可用：info | libs | export | import | decode | check | backup | health`)
  process.exitCode = 2
}
