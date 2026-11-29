/**
 * SQLite 记忆存储：多库（日常/生产）、分层加密、检索缓存、去重与迁移。
 *
 * v0.1.0 的结构（PRAGMA user_version = 4）：
 *  - libraries：库名、模式、描述、每库加密层数（0=跟随模式）、AI 是否可用；
 *  - memories：新增 library_id / enc / chars；content 可能是明文，也可能是 dsm2 分层密文；
 *  - 旧库 v1/v2 自动迁移：补列、按 mode 归入默认库、user_version=3。
 *
 * 加密策略：
 *  - 生产库默认 10 层 AES-256-GCM（可 6-16），日常库默认 2 层（1-4）；
 *  - 每层密钥由主密钥 HKDF 派生，主密钥在单独 key 文件（0600）；
 *  - 信封头记录层数，因此改层数后旧数据仍可解密；
 *  - 只加密正文；类型/标签/重要度/库名等元数据保持明文，用于过滤与统计；
 *  - 解密结果按 (id, updated_at) 缓存在内存，避免重复解密。
 *
 * 这个模块只依赖 node 内置模块与 search/text/crypto，可被 PC 端脚本直接导入。
 */

import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { normalizeText } from './text.js'
import { KINDS, recentRows, scoreRows } from './search.js'
import { loadOrCreateKey, open as openSealed, seal, isSealed, layerCount } from './crypto.js'

const SCHEMA_VERSION = 5
const MODES = ['daily', 'production']

const TABLE_SCHEMA = `
CREATE TABLE IF NOT EXISTS libraries (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  name              TEXT    NOT NULL UNIQUE,
  mode              TEXT    NOT NULL DEFAULT 'daily',
  description       TEXT    NOT NULL DEFAULT '',
  encryption_layers INTEGER NOT NULL DEFAULT 0,
  ai_enabled        INTEGER NOT NULL DEFAULT 1,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS memories (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  content     TEXT    NOT NULL,
  norm_hash   TEXT    NOT NULL,
  kind        TEXT    NOT NULL DEFAULT 'fact',
  tags        TEXT    NOT NULL DEFAULT '[]',
  importance  INTEGER NOT NULL DEFAULT 3,
  confidence  INTEGER NOT NULL DEFAULT 3,
  pinned      INTEGER NOT NULL DEFAULT 0,
  muted       INTEGER NOT NULL DEFAULT 0,
  review_at   INTEGER,
  source      TEXT    NOT NULL DEFAULT 'tool',
  mode        TEXT,
  library_id  INTEGER NOT NULL DEFAULT 1,
  enc         INTEGER NOT NULL DEFAULT 0,
  chars       INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  hits        INTEGER NOT NULL DEFAULT 0,
  last_hit_at INTEGER,
  expires_at  INTEGER
);
CREATE TABLE IF NOT EXISTS meta (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS attachments (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_id  INTEGER NOT NULL,
  name       TEXT    NOT NULL,
  mime       TEXT    NOT NULL DEFAULT 'application/octet-stream',
  size       INTEGER NOT NULL,
  sha256     TEXT    NOT NULL,
  data       TEXT    NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY(memory_id) REFERENCES memories(id) ON DELETE CASCADE
);
`

const INDEX_SCHEMA = `
CREATE INDEX IF NOT EXISTS idx_memories_hash    ON memories(norm_hash);
CREATE INDEX IF NOT EXISTS idx_memories_kind    ON memories(kind);
CREATE INDEX IF NOT EXISTS idx_memories_mode    ON memories(mode);
CREATE INDEX IF NOT EXISTS idx_memories_library ON memories(library_id);
CREATE INDEX IF NOT EXISTS idx_memories_updated ON memories(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_attachments_memory ON attachments(memory_id);
`

/** 内容归一化指纹：用于精确去重（只存哈希，不泄露明文）。 */
export function fingerprint(content) {
  return createHash('sha256').update(normalizeText(content)).digest('hex').slice(0, 32)
}

/** 安全地解析 tags JSON。 */
export function parseTags(text) {
  try {
    const value = JSON.parse(text ?? '[]')
    return Array.isArray(value) ? value.filter((tag) => typeof tag === 'string') : []
  } catch {
    return []
  }
}

function fromTags(tags) {
  if (tags.includes('mode:production')) return 'production'
  if (tags.includes('mode:daily')) return 'daily'
  return null
}

export function trigramSet(text) {
  const set = new Set()
  if (text.length < 3) {
    if (text !== '') set.add(text)
    return set
  }
  for (let index = 0; index + 3 <= text.length; index += 1) set.add(text.slice(index, index + 3))
  return set
}

export function jaccard(left, right) {
  if (left.size === 0 && right.size === 0) return 1
  if (left.size === 0 || right.size === 0) return 0
  let intersection = 0
  const [small, large] = left.size <= right.size ? [left, right] : [right, left]
  for (const value of small) if (large.has(value)) intersection += 1
  return intersection / (left.size + right.size - intersection)
}

function libraryView(row, count = 0) {
  return {
    id: row.id,
    name: row.name,
    mode: row.mode,
    description: row.description ?? '',
    encryptionLayers: row.encryption_layers ?? 0,
    aiEnabled: row.ai_enabled !== 0,
    count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export class MemoryStore {
  /**
   * @param {string} file SQLite 文件
   * @param {{encryption?:boolean, keyPath?:string, layersFor?:(mode:string, override:number)=>number, libraryLimit?:(mode:string)=>number, defaultNames?:{daily?:string, production?:string}}} [options]
   */
  constructor(file, options = {}) {
    this.file = file
    this.options = {
      encryption: options.encryption === true,
      keyPath: options.keyPath ?? null,
      layersFor: typeof options.layersFor === 'function' ? options.layersFor : () => 0,
      libraryLimit: typeof options.libraryLimit === 'function' ? options.libraryLimit : () => 1000,
      defaultNames: options.defaultNames ?? { daily: '日常', production: '生产' },
      autoBackupBeforeMigration: options.autoBackupBeforeMigration !== false,
      checkIntegrityOnOpen: options.checkIntegrityOnOpen === true,
      backupDir: options.backupDir ?? null,
      maxAttachments: options.maxAttachments ?? 5,
      maxAttachmentBytes: options.maxAttachmentBytes ?? 10_000_000,
      readOnly: options.readOnly === true,
    }
    this.db = null
    this.version = 0
    this.rowsCache = null
    this.plain = new Map()
    this.master = null
    this.migrated = false
    this.seeded = false
    this.backupPath = null
    this.backupError = null
    this.integrityError = null
    this.dataVersion = 0
  }

  open() {
    if (this.db !== null) return this
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      if (this.options.readOnly) {
        const db = new DatabaseSync(this.file, { readOnly: true })
        try { db.exec('PRAGMA query_only = ON') } catch { /* ignore */ }
        this.db = db
        this.version += 1
        return this
      }
      const db = new DatabaseSync(this.file)
      try { db.exec('PRAGMA journal_mode = WAL') } catch { try { db.exec('PRAGMA journal_mode = DELETE') } catch { /* read-only media */ } }
      db.exec('PRAGMA synchronous = NORMAL')
      db.exec('PRAGMA busy_timeout = 5000')
      db.exec('PRAGMA foreign_keys = ON')
      db.exec('PRAGMA temp_store = MEMORY')
      db.exec('PRAGMA secure_delete = ON')
      db.exec(TABLE_SCHEMA)
      const before = this.#userVersion(db)
      if (before > 0 && before < SCHEMA_VERSION && this.options.autoBackupBeforeMigration) this.#backupBeforeMigration(db, before)
      this.migrated = this.#migrate(db)
      if (this.options.checkIntegrityOnOpen) {
        try {
          const rows = db.prepare('PRAGMA quick_check').all()
          if (!rows.every((row) => row.quick_check === 'ok')) this.integrityError = rows.map((row) => row.quick_check).join('; ')
        } catch (error) { this.integrityError = error instanceof Error ? error.message : String(error) }
      }
      this.seeded = this.#seedLibraries(db)
      db.exec(INDEX_SCHEMA)
      this.db = db
      this.version += 1
      this.rowsCache = null
    } catch (error) {
      throw new Error(`无法打开记忆数据库 ${this.file}：${error instanceof Error ? error.message : String(error)}`)
    }
    return this
  }

  /** 读取列名。 */
  #columns(db) {
    try {
      return db.prepare('PRAGMA table_info(memories)').all().map((row) => row.name)
    } catch {
      return []
    }
  }

  /** v1/v2 → v3：补列、建默认库、按 mode 归档。幂等。 */
  #migrate(db) {
    let current = 0
    try {
      current = Number(db.prepare('PRAGMA user_version').get().user_version ?? 0)
    } catch {
      current = 0
    }
    if (current >= SCHEMA_VERSION) return false
    const columns = this.#columns(db)
    if (columns.length > 0) {
      if (!columns.includes('mode')) db.exec('ALTER TABLE memories ADD COLUMN mode TEXT')
      if (!columns.includes('library_id')) db.exec('ALTER TABLE memories ADD COLUMN library_id INTEGER NOT NULL DEFAULT 1')
      if (!columns.includes('enc')) db.exec('ALTER TABLE memories ADD COLUMN enc INTEGER NOT NULL DEFAULT 0')
      if (!columns.includes('chars')) db.exec('ALTER TABLE memories ADD COLUMN chars INTEGER NOT NULL DEFAULT 0')
      if (!columns.includes('confidence')) db.exec('ALTER TABLE memories ADD COLUMN confidence INTEGER NOT NULL DEFAULT 3')
      if (!columns.includes('pinned')) db.exec('ALTER TABLE memories ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0')
      if (!columns.includes('muted')) db.exec('ALTER TABLE memories ADD COLUMN muted INTEGER NOT NULL DEFAULT 0')
      if (!columns.includes('review_at')) db.exec('ALTER TABLE memories ADD COLUMN review_at INTEGER')
    }
    db.exec(TABLE_SCHEMA)
    this.#seedLibraries(db)
    const daily = db.prepare("SELECT id FROM libraries WHERE mode = 'daily' ORDER BY id LIMIT 1").get()
    const production = db.prepare("SELECT id FROM libraries WHERE mode = 'production' ORDER BY id LIMIT 1").get()
    const dailyId = daily?.id ?? 1
    const productionId = production?.id ?? dailyId
    if (columns.length > 0) {
      if (current <= 2) db.prepare('UPDATE memories SET library_id = CASE WHEN mode = ? THEN ? ELSE ? END').run('production', productionId, dailyId)
      else db.prepare('UPDATE memories SET library_id = CASE WHEN mode = ? THEN ? ELSE ? END WHERE library_id IS NULL OR library_id = 0').run('production', productionId, dailyId)
      db.prepare('UPDATE memories SET chars = LENGTH(content) WHERE chars = 0').run()
      db.prepare('UPDATE memories SET enc = 0 WHERE enc IS NULL').run()
      db.prepare('UPDATE memories SET confidence = 3 WHERE confidence IS NULL OR confidence = 0').run()
      // 旧版本/状态类记忆默认静音，避免升级后被自动召回造成“记忆与当前对话混淆”。
      db.prepare("UPDATE memories SET muted = 1 WHERE tags LIKE '%\"版本\"%' OR tags LIKE '%\"发布\"%' OR tags LIKE '%\"状态\"%'").run()
    }
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
    return true
  }

  /** 保证每个模式至少有一个默认库。 */
  #seedLibraries(db) {
    let seeded = false
    const now = Date.now()
    for (const mode of MODES) {
      const existing = db.prepare('SELECT id FROM libraries WHERE mode = ? ORDER BY id LIMIT 1').get(mode)
      if (existing !== undefined) continue
      let name = String(this.options.defaultNames?.[mode] ?? (mode === 'daily' ? '日常' : '生产')).trim() || (mode === 'daily' ? '日常' : '生产')
      let candidate = name
      let suffix = 2
      while (db.prepare('SELECT id FROM libraries WHERE name = ?').get(candidate) !== undefined) {
        candidate = `${name} ${suffix}`
        suffix += 1
      }
      db.prepare('INSERT INTO libraries (name, mode, description, encryption_layers, ai_enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(candidate, mode, '', 0, 1, now, now)
      seeded = true
    }
    return seeded
  }

  #userVersion(db) {
    try { return Number(db.prepare('PRAGMA user_version').get().user_version ?? 0) } catch { return 0 }
  }

  /** 迁移前做一致性备份（VACUUM INTO），失败不阻断迁移。 */
  #backupBeforeMigration(db, version) {
    try {
      const dir = this.options.backupDir ?? dirname(this.file)
      mkdirSync(dir, { recursive: true })
      const stamp = new Date().toISOString().replace(/[:.]/gu, '-')
      const target = `${this.file}.bak-v${version}-${stamp}`
      db.exec(`VACUUM INTO '${target.replace(/'/gu, "''")}'`)
      try { chmodSync(target, 0o600) } catch { /* Windows/POSIX 只读介质 */ }
      this.backupPath = target
    } catch (error) {
      this.backupError = error instanceof Error ? error.message : String(error)
    }
  }

  close() {
    const db = this.db
    this.db = null
    this.rowsCache = null
    this.plain.clear()
    this.master = null
    this.version += 1
    if (db === null) return
    if (this.options.readOnly !== true) { try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)') } catch { /* ignore */ } }
    try {
      db.close()
    } catch {
      /* 关闭失败不阻断卸载 */
    }
  }

  #db() {
    this.open()
    return this.db
  }

  #bump() {
    this.version += 1
    this.rowsCache = null
  }

  #masterKey(create = true) {
    if (this.master !== null) return this.master
    if (!this.options.keyPath) throw new Error('未配置加密 key 文件路径（keyPath）')
    this.master = loadOrCreateKey(this.options.keyPath, { create })
    return this.master
  }

  /** 一个库实际使用的加密层数；0 表示明文。 */
  #layersFor(library) {
    if (!this.options.encryption) return 0
    const override = Number(library?.encryptionLayers) || 0
    return this.options.layersFor(library?.mode ?? 'daily', override)
  }

  /** 加密正文；返回存储字符串与 enc 标记。 */
  #sealContent(content, library) {
    const layers = this.#layersFor(library)
    if (layers <= 0) return { stored: content, enc: 0, layers: 0 }
    return { stored: seal(content, this.#masterKey(true), layers), enc: 1, layers }
  }

  /** 解密一行（按 id+updated_at 缓存明文）。 */
  #plainOf(raw) {
    if (raw.enc !== 1) return raw.content
    const hit = this.plain.get(raw.id)
    if (hit !== undefined && hit.updatedAt === raw.updated_at) return hit.text
    if (!isSealed(raw.content)) throw new Error(`记忆 #${raw.id} 标记为加密，但内容不是 dsm2 信封`)
    let text
    try {
      text = openSealed(raw.content, this.#masterKey(false))
    } catch (error) {
      throw new Error(`无法解密记忆 #${raw.id}：${error instanceof Error ? error.message : String(error)}（请确认 key 文件与数据库配套）`)
    }
    this.plain.set(raw.id, { updatedAt: raw.updated_at, text })
    return text
  }

  /** 数据库行 → 带明文与库信息的对象。 */
  #toRow(raw, library) {
    const tags = parseTags(raw.tags)
    const mode = raw.mode ?? library?.mode ?? fromTags(tags)
    const content = this.#plainOf(raw)
    return {
      id: raw.id,
      content,
      kind: raw.kind,
      tags,
      importance: raw.importance,
      confidence: raw.confidence ?? 3,
      pinned: raw.pinned === 1,
      muted: raw.muted === 1,
      reviewAt: raw.review_at ?? null,
      source: raw.source,
      mode,
      libraryId: raw.library_id,
      library: library?.name ?? '',
      libraryMode: library?.mode ?? mode ?? 'daily',
      libraryEncryptionLayers: library?.encryptionLayers ?? 0,
      libraryAiEnabled: library?.aiEnabled !== false,
      enc: raw.enc === 1,
      layers: raw.enc === 1 ? layerCount(raw.content) : 0,
      chars: raw.chars || content.length,
      createdAt: raw.created_at,
      updatedAt: raw.updated_at,
      hits: raw.hits,
      lastHitAt: raw.last_hit_at,
      expiresAt: raw.expires_at,
      contentNorm: normalizeText(content),
      tagNorm: normalizeText(tags.join(' ')),
    }
  }

  /** 读取一个/一组库；库名大小写不敏感。 */
  libraries() {
    const db = this.#db()
    const rows = db.prepare('SELECT * FROM libraries ORDER BY mode ASC, id ASC').all()
    return rows.map((row) => {
      const count = Number(db.prepare('SELECT COUNT(*) AS n FROM memories WHERE library_id = ?').get(row.id).n)
      return libraryView(row, count)
    })
  }

  getLibrary(ref) {
    if (ref === undefined || ref === null || ref === '') return null
    const db = this.#db()
    if (typeof ref === 'number' || /^\d+$/u.test(String(ref))) {
      const row = db.prepare('SELECT * FROM libraries WHERE id = ?').get(Number(ref))
      return row === undefined ? null : libraryView(row, Number(db.prepare('SELECT COUNT(*) AS n FROM memories WHERE library_id = ?').get(row.id).n))
    }
    const row = db.prepare('SELECT * FROM libraries WHERE name = ? COLLATE NOCASE').get(String(ref).trim())
    return row === undefined ? null : libraryView(row, Number(db.prepare('SELECT COUNT(*) AS n FROM memories WHERE library_id = ?').get(row.id).n))
  }

  /** 当前模式的默认库：先按名字找，找不到用该模式第一个库。 */
  defaultLibrary(mode) {
    const wanted = this.options.defaultNames?.[mode]
    if (wanted) {
      const found = this.getLibrary(wanted)
      if (found !== null && found.mode === mode) return found
    }
    const list = this.libraries().filter((library) => library.mode === mode)
    return list[0] ?? null
  }

  /** AI 可用的库：aiEnabled 且（allowed 为空或名字在 allowed 里）。 */
  allowedLibraries(names = []) {
    const set = Array.isArray(names) ? names.map((name) => String(name).trim()).filter(Boolean) : []
    return this.libraries().filter((library) => library.aiEnabled && (set.length === 0 || set.includes(library.name)))
  }

  createLibrary({ name, mode = 'daily', description = '', encryptionLayers = 0, aiEnabled = true }) {
    const cleanName = String(name ?? '').trim()
    if (cleanName === '' || cleanName.length > 32) throw new Error('库名必须是 1-32 个字符')
    if (!MODES.includes(mode)) throw new Error(`未知模式：${mode}`)
    const layers = Math.max(0, Math.min(16, Math.round(Number(encryptionLayers) || 0)))
    const limit = this.options.libraryLimit(mode)
    if (limit > 0 && this.libraries().filter((library) => library.mode === mode).length >= limit) {
      throw new Error(`${mode === 'daily' ? '日常' : '生产'}库数量已达上限 ${limit}`)
    }
    const now = Date.now()
    try {
      const result = this.#db()
        .prepare('INSERT INTO libraries (name, mode, description, encryption_layers, ai_enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(cleanName, mode, String(description ?? '').slice(0, 200), layers, aiEnabled ? 1 : 0, now, now)
      this.#bump()
      return this.getLibrary(Number(result.lastInsertRowid))
    } catch (error) {
      throw new Error(`创建库失败（库名可能重复）：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  updateLibrary(ref, patch = {}) {
    const library = this.getLibrary(ref)
    if (library === null) return null
    const db = this.#db()
    const sets = []
    const values = []
    const fields = []
    if (patch.name !== undefined) {
      const name = String(patch.name).trim()
      if (name === '' || name.length > 32) throw new Error('库名必须是 1-32 个字符')
      sets.push('name = ?')
      values.push(name)
      fields.push('name')
    }
    if (patch.mode !== undefined) {
      if (!MODES.includes(patch.mode)) throw new Error(`未知模式：${patch.mode}`)
      sets.push('mode = ?')
      values.push(patch.mode)
      fields.push('mode')
    }
    if (patch.description !== undefined) {
      sets.push('description = ?')
      values.push(String(patch.description).slice(0, 200))
      fields.push('description')
    }
    if (patch.encryptionLayers !== undefined) {
      const layers = Math.max(0, Math.min(16, Math.round(Number(patch.encryptionLayers) || 0)))
      sets.push('encryption_layers = ?')
      values.push(layers)
      fields.push('encryptionLayers')
    }
    if (patch.aiEnabled !== undefined) {
      sets.push('ai_enabled = ?')
      values.push(patch.aiEnabled ? 1 : 0)
      fields.push('aiEnabled')
    }
    if (sets.length === 0) return { id: library.id, fields: [] }
    sets.push('updated_at = ?')
    values.push(Date.now())
    db.prepare(`UPDATE libraries SET ${sets.join(', ')} WHERE id = ?`).run(...values, library.id)
    if (patch.mode !== undefined) db.prepare('UPDATE memories SET mode = ? WHERE library_id = ?').run(patch.mode, library.id)
    this.#bump()
    return { id: library.id, fields }
  }

  deleteLibrary(ref, { force = false } = {}) {
    const library = this.getLibrary(ref)
    if (library === null) return { deleted: false, removed: 0 }
    const db = this.#db()
    const count = Number(db.prepare('SELECT COUNT(*) AS n FROM memories WHERE library_id = ?').get(library.id).n)
    if (count > 0 && !force) throw new Error(`库“${library.name}”里还有 ${count} 条记忆；需要 force=true 才会连记忆一起删除`)
    db.prepare('DELETE FROM memories WHERE library_id = ?').run(library.id)
    db.prepare('DELETE FROM libraries WHERE id = ?').run(library.id)
    this.#bump()
    return { deleted: true, removed: count }
  }

  count(options = {}) {
    const now = options.now ?? Date.now()
    const db = this.#db()
    if (options.includeExpired === true) return Number(db.prepare('SELECT COUNT(*) AS n FROM memories').get().n)
    return Number(db.prepare('SELECT COUNT(*) AS n FROM memories WHERE expires_at IS NULL OR expires_at > ?').get(now).n)
  }

  get schemaVersion() {
    try {
      return Number(this.#db().prepare('PRAGMA user_version').get().user_version ?? 0)
    } catch {
      return 0
    }
  }

  /** 在一个写事务里执行同步回调；失败回滚。 */
  withTransaction(fn) {
    const db = this.#db()
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) {
      try { db.exec('ROLLBACK') } catch { /* ignore */ }
      throw error
    }
  }

  /** 当前连接看到的数据版本；其他连接提交后会变化。 */
  #dataVersion() {
    try { return Number(this.#db().prepare('PRAGMA data_version').get().data_version ?? 0) } catch { return 0 }
  }

  /** 读取行（按库集合缓存），加密行在这里解密。 */
  #rows(libraryIds) {
    const ids = Array.isArray(libraryIds) ? [...new Set(libraryIds.map(Number).filter(Number.isInteger))].sort((a, b) => a - b) : null
    if (ids !== null && ids.length === 0) return []
    const key = ids === null ? '*' : ids.join(',')
    const dv = this.#dataVersion()
    if (this.rowsCache !== null && this.rowsCache.version === this.version && this.rowsCache.dv === dv && this.rowsCache.key === key) return this.rowsCache.rows
    const db = this.#db()
    const raw = ids === null
      ? db.prepare('SELECT * FROM memories ORDER BY updated_at DESC').all()
      : db.prepare(`SELECT * FROM memories WHERE library_id IN (${ids.map(() => '?').join(', ')}) ORDER BY updated_at DESC`).all(...ids)
    const libraries = new Map(this.libraries().map((library) => [library.id, library]))
    const rows = raw.map((row) => this.#toRow(row, libraries.get(row.library_id) ?? null))
    this.rowsCache = { version: this.version, dv, key, rows }
    return rows
  }

  /**
   * 保存一条记忆。
   * @param {{content:string, kind:string, tags:string[], importance:number, source?:string, mode?:string, libraryId?:number, library?:string, expiresAt?:number|null, dedupe?:boolean, similarityThreshold?:number, now?:number}} input
   */
  save(input) {
    const now = input.now ?? Date.now()
    const dedupe = input.dedupe !== false
    const plaintext = String(input.content)
    if (plaintext.trim() === '') throw new Error('content 不能为空')
    const kind = KINDS.includes(input.kind) ? input.kind : 'fact'
    const tags = [...new Set((input.tags ?? []).map((tag) => String(tag).trim().toLowerCase()).filter(Boolean))].slice(0, 12)
    const importance = Math.max(1, Math.min(5, Math.round(input.importance ?? 3)))
    const confidence = Math.max(1, Math.min(5, Math.round(input.confidence ?? 3)))
    const pinned = input.pinned === true ? 1 : 0
    const muted = input.muted === true ? 1 : 0
    const reviewAt = Number.isFinite(input.reviewAt) && input.reviewAt > now ? Math.round(input.reviewAt) : null
    const expiresAt = Number.isFinite(input.expiresAt) && input.expiresAt > now ? Math.round(input.expiresAt) : null
    const attachments = Array.isArray(input.attachments) ? input.attachments : []
    const library = input.libraryId !== undefined || input.library !== undefined
      ? this.getLibrary(input.libraryId ?? input.library)
      : this.defaultLibrary(input.mode ?? 'daily')
    if (library === null) throw new Error('找不到目标库')
    const mode = library.mode
    const db = this.#db()
    const normHash = fingerprint(plaintext)

    if (dedupe) {
      const existing = db.prepare('SELECT * FROM memories WHERE norm_hash = ? AND library_id = ? ORDER BY id LIMIT 1').get(normHash, library.id)
      if (existing !== undefined) {
        const merged = this.#mergeExisting(existing, { now, tags, importance, confidence, pinned, mode, expiresAt, library })
        const attached = this.#insertAttachments(existing.id, attachments, library, now)
        return { ...merged, attachments: attached, duplicate: true, similarity: 1 }
      }
    }

    const threshold = Number.isFinite(input.similarityThreshold) ? Math.max(0, Math.min(1, input.similarityThreshold)) : 0
    if (dedupe && threshold > 0 && plaintext.length >= 4) {
      const grams = trigramSet(normalizeText(plaintext))
      const candidates = db.prepare('SELECT * FROM memories WHERE library_id = ? AND kind = ? ORDER BY updated_at DESC LIMIT 600').all(library.id, kind)
      const libraries = new Map(this.libraries().map((item) => [item.id, item]))
      let best = null
      for (const raw of candidates) {
        const candidate = this.#toRow(raw, libraries.get(raw.library_id) ?? null)
        if (candidate.content.length < 4) continue
        const similarity = jaccard(grams, trigramSet(candidate.contentNorm))
        if (similarity >= threshold && (best === null || similarity > best.similarity)) best = { candidate, similarity }
      }
      if (best !== null) {
        const merged = this.#mergeExisting(
          { id: best.candidate.id, kind: best.candidate.kind, tags: JSON.stringify(best.candidate.tags), importance: best.candidate.importance, expires_at: best.candidate.expiresAt },
          { now, tags, importance, confidence, pinned, mode, expiresAt, library },
        )
        const attached = this.#insertAttachments(best.candidate.id, attachments, library, now)
        return { ...merged, attachments: attached, duplicate: true, similarity: Math.round(best.similarity * 1000) / 1000 }
      }
    }

    const sealed = this.#sealContent(plaintext, library)
    const result = db
      .prepare('INSERT INTO memories (content, norm_hash, kind, tags, importance, confidence, pinned, muted, review_at, source, mode, library_id, enc, chars, created_at, updated_at, hits, last_hit_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?)')
      .run(sealed.stored, normHash, kind, JSON.stringify(tags), importance, confidence, pinned, muted, reviewAt, String(input.source ?? 'tool'), mode, library.id, sealed.enc, plaintext.length, now, now, expiresAt)
    const id = Number(result.lastInsertRowid)
    this.plain.set(id, { updatedAt: now, text: plaintext })
    this.#bump()
    const savedAttachments = this.#insertAttachments(id, attachments, library, now)
    return {
      id,
      duplicate: false,
      kind,
      importance,
      confidence,
      pinned: pinned === 1,
      muted: muted === 1,
      reviewAt,
      tags,
      mode,
      library: library.name,
      libraryId: library.id,
      enc: sealed.enc === 1,
      layers: sealed.layers,
      attachments: savedAttachments,
      similarity: 0,
    }
  }

  #insertAttachments(memoryId, attachments, library, now) {
    if (!Array.isArray(attachments) || attachments.length === 0) return []
    if (attachments.length > this.options.maxAttachments) throw new Error(`附件数量超过上限（${this.options.maxAttachments}）`)
    const db = this.#db()
    const out = []
    for (const item of attachments) {
      const data = Buffer.isBuffer(item?.data) ? item.data : null
      if (data === null) throw new Error('附件 data 必须是 Buffer')
      if (data.length === 0) throw new Error('附件不能为空')
      if (data.length > this.options.maxAttachmentBytes) throw new Error(`附件超过 ${this.options.maxAttachmentBytes} 字节上限`)
      const name = String(item.name ?? 'attachment').replace(/[\\/:*?"<>|\u0000-\u001f]/gu, '_').trim().slice(0, 200) || 'attachment'
      const mime = String(item.mime ?? 'application/octet-stream').slice(0, 100)
      const sha256 = createHash('sha256').update(data).digest('hex')
      const sealed = this.#sealContent(data.toString('base64'), library)
      const result = db.prepare('INSERT INTO attachments (memory_id, name, mime, size, sha256, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(memoryId, name, mime, data.length, sha256, sealed.stored, now)
      out.push({ id: Number(result.lastInsertRowid), name, mime, size: data.length, sha256: sha256.slice(0, 16) })
    }
    this.#bump()
    return out
  }

  #mergeExisting(existing, { now, tags, importance, confidence, pinned, mode, expiresAt, library }) {
    const db = this.#db()
    const mergedTags = [...new Set([...parseTags(existing.tags), ...tags])].slice(0, 12)
    const mergedImportance = Math.max(existing.importance, importance)
    db.prepare('UPDATE memories SET tags = ?, importance = MAX(importance, ?), confidence = MAX(confidence, ?), pinned = MAX(pinned, ?), updated_at = ?, expires_at = ?, mode = COALESCE(?, mode) WHERE id = ?').run(
      JSON.stringify(mergedTags),
      mergedImportance,
      Math.max(1, Math.min(5, Math.round(confidence ?? existing.confidence ?? 3))),
      pinned ? 1 : (existing.pinned ? 1 : 0),
      now,
      expiresAt ?? existing.expires_at ?? null,
      mode,
      existing.id,
    )
    this.plain.delete(existing.id)
    this.#bump()
    return {
      id: existing.id,
      kind: existing.kind ?? 'fact',
      importance: mergedImportance,
      confidence: Math.max(1, Math.min(5, Math.round(confidence ?? existing.confidence ?? 3))),
      pinned: pinned === true || pinned === 1 || existing.pinned === 1,
      tags: mergedTags,
      mode: mode ?? existing.mode ?? library?.mode ?? 'daily',
      library: library?.name ?? '',
      libraryId: existing.library_id ?? library?.id ?? 0,
      enc: existing.enc === 1,
      layers: existing.enc === 1 ? layerCount(existing.content) : 0,
      similarity: 1,
    }
  }

  /** 一条记忆的附件元数据（不含正文）。 */
  attachmentsFor(memoryId) {
    return this.#db().prepare('SELECT id, name, mime, size, sha256, created_at FROM attachments WHERE memory_id = ? ORDER BY id').all(Number(memoryId)).map((row) => ({
      id: row.id, name: row.name, mime: row.mime, size: row.size, sha256: row.sha256, createdAt: row.created_at,
    }))
  }

  /** 读取附件并解密；返回 Buffer。 */
  getAttachment(id) {
    const raw = this.#db().prepare('SELECT a.*, m.library_id FROM attachments a JOIN memories m ON m.id = a.memory_id WHERE a.id = ?').get(Number(id))
    if (raw === undefined) return null
    const library = this.getLibrary(raw.library_id)
    if (library === null) return null
    const text = raw.data.startsWith('dsm2:') ? openSealed(raw.data, this.#masterKey(false)) : raw.data
    return { id: raw.id, memoryId: raw.memory_id, name: raw.name, mime: raw.mime, size: raw.size, sha256: raw.sha256, data: Buffer.from(text, 'base64') }
  }

  /** 只读取元数据（不解密），用于权限检查。 */
  metaOf(id) {
    const raw = this.#db().prepare('SELECT id, library_id, mode, enc FROM memories WHERE id = ?').get(Number(id))
    if (raw === undefined) return null
    const library = this.getLibrary(raw.library_id)
    return { id: raw.id, libraryId: raw.library_id, library: library?.name ?? '', mode: raw.mode ?? library?.mode ?? null, enc: raw.enc === 1 }
  }

  get(id) {
    const raw = this.#db().prepare('SELECT * FROM memories WHERE id = ?').get(Number(id))
    if (raw === undefined) return null
    const library = this.getLibrary(raw.library_id)
    return this.#toRow(raw, library)
  }

  /**
   * 修改一条记忆。
   * @param {{id:number, content?:string, kind?:string, tags?:string[], importance?:number, mode?:string, libraryId?:number, library?:string, clearExpiry?:boolean, expiresAt?:number|null}} patch
   */
  update(patch) {
    const db = this.#db()
    const id = Number(patch.id)
    const existing = db.prepare('SELECT * FROM memories WHERE id = ?').get(id)
    if (existing === undefined) return null
    const currentLibrary = this.getLibrary(existing.library_id)
    const libraryChanged = patch.libraryId !== undefined || patch.library !== undefined
    const targetLibrary = libraryChanged ? this.getLibrary(patch.libraryId ?? patch.library) : currentLibrary
    if (targetLibrary === null) return null
    const moved = libraryChanged && (currentLibrary === null || targetLibrary.id !== currentLibrary.id)
    const sets = []
    const values = []
    const fields = []
    let plaintext = null

    if (patch.content !== undefined || moved) {
      plaintext = patch.content !== undefined ? String(patch.content) : this.#plainOf(existing)
      if (plaintext.trim() === '') throw new Error('content 不能为空')
      const sealed = this.#sealContent(plaintext, targetLibrary)
      sets.push('content = ?', 'norm_hash = ?', 'chars = ?', 'enc = ?')
      values.push(sealed.stored, fingerprint(plaintext), plaintext.length, sealed.enc)
      fields.push('content')
      if (moved) {
        sets.push('library_id = ?', 'mode = ?')
        values.push(targetLibrary.id, targetLibrary.mode)
        fields.push('library', 'mode')
      }
    }
    if (patch.kind !== undefined && KINDS.includes(patch.kind)) {
      sets.push('kind = ?')
      values.push(patch.kind)
      fields.push('kind')
    }
    if (patch.tags !== undefined) {
      const tags = [...new Set(patch.tags.map((tag) => String(tag).trim().toLowerCase()).filter(Boolean))].slice(0, 12)
      sets.push('tags = ?')
      values.push(JSON.stringify(tags))
      fields.push('tags')
    }
    if (patch.importance !== undefined) {
      const importance = Math.max(1, Math.min(5, Math.round(patch.importance)))
      sets.push('importance = ?')
      values.push(importance)
      fields.push('importance')
    }
    if (patch.confidence !== undefined) {
      const confidence = Math.max(1, Math.min(5, Math.round(patch.confidence)))
      sets.push('confidence = ?')
      values.push(confidence)
      fields.push('confidence')
    }
    if (patch.pinned !== undefined) {
      sets.push('pinned = ?')
      values.push(patch.pinned ? 1 : 0)
      fields.push('pinned')
    }
    if (patch.muted !== undefined) {
      sets.push('muted = ?')
      values.push(patch.muted ? 1 : 0)
      fields.push('muted')
    }
    if (patch.reviewInDays !== undefined) {
      const days = Number(patch.reviewInDays)
      if (!Number.isFinite(days) || days <= 0) throw new Error('reviewInDays 必须大于 0')
      sets.push('review_at = ?')
      values.push(Date.now() + Math.round(days * 86_400_000))
      fields.push('reviewAt')
    } else if (patch.reviewAt !== undefined) {
      sets.push('review_at = ?')
      values.push(Number.isFinite(patch.reviewAt) ? Math.round(patch.reviewAt) : null)
      fields.push('reviewAt')
    }
    if (patch.mode !== undefined && !moved) {
      if (!MODES.includes(patch.mode)) return null
      sets.push('mode = ?')
      values.push(patch.mode)
      fields.push('mode')
    }
    if (patch.clearExpiry === true) {
      sets.push('expires_at = NULL')
      fields.push('expiresAt')
    } else if (patch.expiresAt !== undefined) {
      sets.push('expires_at = ?')
      values.push(Number.isFinite(patch.expiresAt) ? Math.round(patch.expiresAt) : null)
      fields.push('expiresAt')
    }
    if (sets.length === 0) return { id, fields: [] }
    const now = Date.now()
    sets.push('updated_at = ?')
    values.push(now)
    db.prepare(`UPDATE memories SET ${sets.join(', ')} WHERE id = ?`).run(...values, id)
    if (plaintext !== null) this.plain.set(id, { updatedAt: now, text: plaintext })
    else this.plain.delete(id)
    this.#bump()
    return { id, fields }
  }

  forget(ids) {
    const clean = [...new Set(ids.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0))]
    if (clean.length === 0) return { removed: 0, ids: [] }
    const placeholders = clean.map(() => '?').join(', ')
    const result = this.#db().prepare(`DELETE FROM memories WHERE id IN (${placeholders})`).run(...clean)
    if (Number(result.changes) > 0) {
      for (const id of clean) this.plain.delete(id)
      this.#bump()
    }
    return { removed: Number(result.changes), ids: clean }
  }

  /**
   * 检索。
   * @param {{query?:string, kind?:string|null, kinds?:string[]|null, tags?:string[], libraryIds?:number[]|null, limit?:number, minScore?:number, minImportance?:number, minConfidence?:number, filterMode?:string|null, mode?:string|null, modeBoost?:number, pinnedBoost?:number, extraTerms?:string[], includeMuted?:boolean, fuzzy?:boolean, includeExpired?:boolean, now?:number, touch?:boolean}} [options]
   */
  /** 返回满足过滤条件的全部行（供语义索引编码；不排序、不计数）。 */
  allRows(options = {}) {
    const now = options.now ?? Date.now()
    const kind = options.kind ?? null
    const kinds = Array.isArray(options.kinds) && options.kinds.length > 0 ? new Set(options.kinds) : null
    const tags = (options.tags ?? []).map((tag) => String(tag).trim().toLowerCase()).filter(Boolean)
    const minImportance = Math.max(0, Math.min(5, Math.round(options.minImportance ?? 0)))
    const filterMode = options.filterMode ?? null
    const includeMuted = options.includeMuted === true
    const minConfidence = Math.max(0, Math.min(5, Math.round(options.minConfidence ?? 0)))
    const includeExpired = options.includeExpired === true
    const rows = []
    for (const row of this.#rows(options.libraryIds ?? null)) {
      if (!includeExpired && row.expiresAt !== null && row.expiresAt <= now) continue
      if (kind !== null && row.kind !== kind) continue
      if (kinds !== null && !kinds.has(row.kind)) continue
      if (filterMode !== null && row.mode !== filterMode) continue
      if (!includeMuted && row.muted === true) continue
      if ((row.confidence ?? 3) < minConfidence) continue
      if (row.importance < minImportance) continue
      if (tags.length > 0 && !tags.some((tag) => row.tags.includes(tag))) continue
      rows.push(row)
    }
    return rows
  }

  search(options = {}) {
    const now = options.now ?? Date.now()
    const limit = Math.max(1, Math.min(100, Math.round(options.limit ?? 8)))
    const query = String(options.query ?? '')
    const kind = options.kind ?? null
    const kinds = Array.isArray(options.kinds) && options.kinds.length > 0 ? new Set(options.kinds) : null
    const tags = (options.tags ?? []).map((tag) => String(tag).trim().toLowerCase()).filter(Boolean)
    const minImportance = Math.max(0, Math.min(5, Math.round(options.minImportance ?? 0)))
    const filterMode = options.filterMode ?? null
    const includeMuted = options.includeMuted === true
    const minConfidence = Math.max(0, Math.min(5, Math.round(options.minConfidence ?? 0)))
    const includeExpired = options.includeExpired === true
    const touch = options.touch !== false
    const rows = []

    for (const row of this.#rows(options.libraryIds ?? null)) {
      if (!includeExpired && row.expiresAt !== null && row.expiresAt <= now) continue
      if (kind !== null && row.kind !== kind) continue
      if (kinds !== null && !kinds.has(row.kind)) continue
      if (filterMode !== null && row.mode !== filterMode) continue
      if (!includeMuted && row.muted === true) continue
      if ((row.confidence ?? 3) < minConfidence) continue
      if (row.importance < minImportance) continue
      if (tags.length > 0 && !tags.some((tag) => row.tags.includes(tag))) continue
      rows.push(row)
    }

    let top
    if (normalizeText(query) === '') {
      top = recentRows(rows, limit)
    } else {
      const minScore = Number.isFinite(options.minScore) ? options.minScore : 0
      let scored = scoreRows(rows, query, {
        now,
        minScore,
        fuzzy: options.fuzzy !== false,
        mode: options.mode ?? null,
        modeBoost: options.modeBoost ?? 0,
        pinnedBoost: options.pinnedBoost ?? 0,
        extraTerms: options.extraTerms ?? [],
        useTrained: options.useTrained === true,
        semantic: options.semantic ?? null,
        semanticScores: options.semanticScores ?? null,
        semanticWeight: options.semanticWeight ?? 0.5,
      })
      top = scored.slice(0, limit)
      if (touch && top.length > 0 && this.options.readOnly !== true) {
        const ids = top.map((row) => row.id)
        this.#db().prepare(`UPDATE memories SET hits = hits + 1, last_hit_at = ? WHERE id IN (${ids.map(() => '?').join(', ')})`).run(now, ...ids)
        if (this.rowsCache !== null) {
          const selected = new Set(ids)
          for (const row of this.rowsCache.rows) {
            if (selected.has(row.id)) {
              row.hits += 1
              row.lastHitAt = now
            }
          }
        }
      }
    }
    return { rows: top, total: rows.length }
  }

  /** 导出（解密后的行）。 */
  exportRows(now = Date.now(), libraryIds = null) {
    return this.#rows(libraryIds)
      .filter((row) => row.expiresAt === null || row.expiresAt > now)
      .sort((a, b) => a.library.localeCompare(b.library) || a.kind.localeCompare(b.kind) || b.updatedAt - a.updatedAt)
      .map((row) => ({ ...row, attachments: this.attachmentsFor(row.id) }))
  }

  /** 把明文旧数据加密（按各自库的层数）。 */
  encryptLegacy(libraryIds = null) {
    const db = this.#db()
    const rows = db.prepare('SELECT * FROM memories WHERE enc = 0').all()
    const libraries = new Map(this.libraries().map((library) => [library.id, library]))
    let count = 0
    for (const raw of rows) {
      if (Array.isArray(libraryIds) && !libraryIds.includes(raw.library_id)) continue
      const library = libraries.get(raw.library_id)
      if (library === undefined) continue
      const sealed = this.#sealContent(raw.content, library)
      if (sealed.enc !== 1) continue
      db.prepare('UPDATE memories SET content = ?, enc = 1 WHERE id = ?').run(sealed.stored, raw.id)
      this.plain.delete(raw.id)
      count += 1
    }
    if (count > 0) this.#bump()
    return count
  }

  /** SQLite 完整性检查。 */
  integrity() {
    try {
      return this.#db().prepare('PRAGMA integrity_check').all().map((row) => row.integrity_check)
    } catch (error) {
      return [`检查失败：${error instanceof Error ? error.message : String(error)}`]
    }
  }

  /** 备份数据库（VACUUM INTO）并复制 key 文件。 */
  backupTo(dir = dirname(this.file)) {
    mkdirSync(dir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/gu, '-')
    const dbTarget = join(dir, `${basename(this.file)}.backup-${stamp}`)
    this.#db().exec(`VACUUM INTO '${dbTarget.replace(/'/gu, "''")}'`)
    try { chmodSync(dbTarget, 0o600) } catch { /* ignore */ }
    let keyTarget = null
    if (this.options.keyPath && existsSync(this.options.keyPath)) {
      keyTarget = join(dir, `${basename(this.options.keyPath)}.backup-${stamp}`)
      copyFileSync(this.options.keyPath, keyTarget)
      try { chmodSync(keyTarget, 0o600) } catch { /* ignore */ }
    }
    return { dbPath: dbTarget, keyPath: keyTarget, bytes: statSync(dbTarget).size }
  }

  /** 回顾：置顶优先，其次重要度/置信度/更新时间；排除静音与过期。 */
  recap(libraryIds = null, limit = 12, now = Date.now()) {
    const rows = this.#rows(libraryIds).filter((row) => !row.muted && (row.expiresAt === null || row.expiresAt > now))
    rows.sort((a, b) => (Number(b.pinned) - Number(a.pinned)) || (b.importance - a.importance) || ((b.confidence ?? 3) - (a.confidence ?? 3)) || (b.updatedAt - a.updatedAt))
    return rows.slice(0, Math.max(1, Math.min(50, Math.round(limit))))
  }

  prune(max, protect = 4) {
    const cap = Math.max(1, Math.round(max))
    const protectedFrom = Math.max(1, Math.min(5, Math.round(protect)))
    const db = this.#db()
    const total = this.count({ includeExpired: true })
    if (total <= cap) return 0
    const overflow = total - cap
    const unprotected = Number(db.prepare('SELECT COUNT(*) AS n FROM memories WHERE importance < ? AND pinned = 0').get(protectedFrom).n)
    const first = Math.min(overflow, unprotected)
    let removed = 0
    if (first > 0) {
      const result = db
        .prepare(`DELETE FROM memories WHERE id IN (
          SELECT id FROM memories WHERE importance < ? AND pinned = 0
          ORDER BY importance ASC, COALESCE(last_hit_at, 0) ASC, updated_at ASC LIMIT ?
        )`).run(protectedFrom, first)
      removed += Number(result.changes)
    }
    const remaining = overflow - removed
    if (remaining > 0) {
      const result = db
        .prepare(`DELETE FROM memories WHERE id IN (
          SELECT id FROM memories ORDER BY pinned ASC, importance ASC, COALESCE(last_hit_at, 0) ASC, updated_at ASC LIMIT ?
        )`).run(remaining)
      removed += Number(result.changes)
    }
    if (removed > 0) {
      this.plain.clear()
      this.#bump()
    }
    return removed
  }

  stats(now = Date.now(), libraryIds = null) {
    const ids = Array.isArray(libraryIds) ? [...new Set(libraryIds.map(Number).filter(Number.isInteger))] : null
    if (ids !== null && ids.length === 0) {
      return { total: 0, byKind: [], byMode: [], byLibrary: [], topTags: [], contentChars: 0, encrypted: 0, pinned: 0, muted: 0, dueReview: 0, dbPath: this.file, dbBytes: 0, expired: 0, oldestAt: 0, newestAt: 0, schemaVersion: this.schemaVersion, migrated: this.migrated, backupPath: this.backupPath, backupError: this.backupError, integrityError: this.integrityError }
    }
    const db = this.#db()
    const extra = ids === null ? '' : ` AND library_id IN (${ids.map(() => '?').join(', ')})`
    const base = `WHERE (expires_at IS NULL OR expires_at > ?)${extra}`
    const params = ids === null ? [now] : [now, ...ids]
    const total = Number(db.prepare(`SELECT COUNT(*) AS n FROM memories ${base}`).get(...params).n)
    const byKind = db.prepare(`SELECT kind, COUNT(*) AS n FROM memories ${base} GROUP BY kind ORDER BY n DESC`).all(...params)
      .map((row) => ({ kind: row.kind, count: Number(row.n) }))
    const byMode = db.prepare(`SELECT COALESCE(mode, ?) AS mode, COUNT(*) AS n FROM memories ${base} GROUP BY COALESCE(mode, ?) ORDER BY n DESC`).all('untagged', ...params, 'untagged')
      .map((row) => ({ mode: row.mode, count: Number(row.n) }))
    const tagCounts = new Map()
    let chars = 0
    let oldestAt = 0
    let newestAt = 0
    for (const raw of db.prepare(`SELECT tags, chars, created_at FROM memories ${base}`).all(...params)) {
      chars += Number(raw.chars) || 0
      if (!oldestAt || (raw.created_at && raw.created_at < oldestAt)) oldestAt = raw.created_at ?? 0
      if ((raw.created_at ?? 0) > newestAt) newestAt = raw.created_at ?? 0
      for (const tag of parseTags(raw.tags)) tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1)
    }
    let dbBytes = 0
    try { dbBytes = statSync(this.file).size } catch { dbBytes = 0 }
    const encrypted = Number(db.prepare(`SELECT COUNT(*) AS n FROM memories ${base} AND enc = 1`).get(...params).n)
    const pinned = Number(db.prepare(`SELECT COUNT(*) AS n FROM memories ${base} AND pinned = 1`).get(...params).n)
    const mutedCount = Number(db.prepare(`SELECT COUNT(*) AS n FROM memories ${base} AND muted = 1`).get(...params).n)
    const dueReview = Number(db.prepare(`SELECT COUNT(*) AS n FROM memories ${base} AND review_at IS NOT NULL AND review_at <= ?`).get(...params, now).n)
    const libraries = this.libraries().filter((library) => ids === null || ids.includes(library.id))
    const byLibrary = libraries.map((library) => ({
      id: library.id,
      name: library.name,
      mode: library.mode,
      count: Number(db.prepare('SELECT COUNT(*) AS n FROM memories WHERE library_id = ?').get(library.id).n),
      allowedCount: Number(db.prepare(`SELECT COUNT(*) AS n FROM memories WHERE library_id = ? AND (expires_at IS NULL OR expires_at > ?)`).get(library.id, now).n),
      aiEnabled: library.aiEnabled,
      encryptionLayers: library.encryptionLayers,
      encrypted: Number(db.prepare('SELECT COUNT(*) AS n FROM memories WHERE library_id = ? AND enc = 1').get(library.id).n),
    }))
    return {
      total,
      byKind,
      byMode,
      byLibrary,
      topTags: [...tagCounts].map(([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count).slice(0, 12),
      contentChars: chars,
      oldestAt,
      newestAt,
      encrypted,
      pinned,
      muted: mutedCount,
      dueReview,
      dbPath: this.file,
      dbBytes,
      expired: Number(db.prepare(`SELECT COUNT(*) AS n FROM memories WHERE expires_at IS NOT NULL AND expires_at <= ?${ids === null ? '' : ` AND library_id IN (${ids.map(() => '?').join(', ')})`}`).get(now, ...(ids ?? [])).n),
      schemaVersion: this.schemaVersion,
      migrated: this.migrated,
      backupPath: this.backupPath,
      backupError: this.backupError,
      integrityError: this.integrityError,
    }
  }

}
