/**
 * 模型可调用的工具（9 个）：
 *   memory_save    写入（指定库；按库模式与加密层数落盘）
 *   memory_search  检索（默认当前模式的 AI 可用库）
 *   memory_update  修正（可换库、重加密）
 *   memory_forget  删除（只允许删除当前模式、AI 可用库里的条目）
 *   memory_stats   统计（只统计当前模式 AI 可用库）
 *   memory_export  导出（Markdown / JSON / 灰文）
 *   memory_library 库管理（list/create/update/delete）
 *   memory_health  健康检查（过期/静音/待复核/低置信/无标签/敏感信息/近似重复）
 *
 * 严格模式隔离：日常模式只能用日常库，生产模式只能用生产库。
 */

import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { loadOrCreateKey } from './crypto.js'
import { jsonPayload, markdownPayload, huiwenPayload, writeExportFile } from './export.js'
import { effectiveConfig, MODES, MODE_LABELS, MODE_PROFILES } from './config.js'
import { allowedLibraries, modeLibraries, modeLibraryIds, requireLibrary, resolveSaveLibrary, resolveSearchLibraries } from './libraries.js'
import { KINDS, KIND_LABELS } from './search.js'
import { buildHealthReport, summarizeHealth } from './health.js'
import { describeFindings, scanSensitive } from './sensitive.js'
import { aliasTerms, isoOf, synonymTerms, truncate } from './text.js'
import { getSemanticIndex } from './semantic.js'

const MAX_TAGS = 12
const MAX_TAG_LEN = 32

function fail(message) { throw new Error(message) }

function cleanTags(tags) {
  if (tags === undefined || tags === null) return []
  if (!Array.isArray(tags)) fail('tags 必须是字符串数组')
  const out = []
  for (const raw of tags) {
    if (typeof raw !== 'string') fail('tags 里只能放字符串')
    const tag = raw.trim().toLowerCase()
    if (tag === '') continue
    if (tag.length > MAX_TAG_LEN) fail(`单个标签最长 ${MAX_TAG_LEN} 个字符：${tag.slice(0, MAX_TAG_LEN)}…`)
    if (!out.includes(tag)) out.push(tag)
  }
  if (out.length > MAX_TAGS) fail(`标签最多 ${MAX_TAGS} 个`)
  return out
}

function cleanImportance(value, fallback = 3) {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value < 1 || value > 5) fail('importance 必须是 1-5 的整数')
  return value
}

function cleanLimit(value, fallback, max = 50) {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value < 1 || value > max) fail(`limit 必须是 1-${max} 的整数`)
  return value
}

function day(ms) { return isoOf(ms) || '未知' }

function line(row, max = 240) {
  const tags = row.tags.length > 0 ? ` #${row.tags.join(' #')}` : ''
  const kind = KIND_LABELS[row.kind] ?? row.kind
  const mode = row.mode ? `${MODE_LABELS[row.mode] ?? row.mode}·` : ''
  const library = row.library ? `${row.library}·` : ''
  return `#${row.id} [${mode}${library}${kind}·重要度${row.importance}] ${truncate(row.content.replace(/\s+/gu, ' '), max)}${tags}`
}

function saveImportanceFor(cfg, mode) {
  return cfg.saveImportance > 0 ? cfg.saveImportance : (MODE_PROFILES[mode]?.saveImportance ?? 3)
}

function layerForRow(cfg, row) {
  if (!cfg.encryptionEnabled) return 0
  return cfg.layersFor(row.libraryMode, row.libraryEncryptionLayers)
}

function libBrief(library) {
  return {
    id: library.id,
    name: library.name,
    mode: library.mode,
    description: library.description ?? '',
    aiEnabled: library.aiEnabled,
    encryptionLayers: library.encryptionLayers,
    count: library.count,
  }
}

function libSchema() {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      id: { type: 'integer', required: true },
      name: { type: 'string', required: true },
      mode: { type: 'string', required: true },
      description: { type: 'string', required: true },
      aiEnabled: { type: 'boolean', required: true },
      encryptionLayers: { type: 'integer', required: true },
      count: { type: 'integer', required: true },
    },
  }
}

function modeTotal(store, cfg) {
  return store.stats(Date.now(), modeLibraryIds(store, cfg)).total
}

const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.heic': 'image/heic', '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown', '.json': 'application/json', '.csv': 'text/csv', '.zip': 'application/zip', '.mp3': 'audio/mpeg', '.mp4': 'video/mp4' }
function mimeOf(path) { return MIME[extname(path).toLowerCase()] ?? 'application/octet-stream' }

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes))} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}

/**
 * @param {{getStore:() => import('./store.js').MemoryStore, cfg: any}} deps
 */
export function createTools({ getStore, cfg }) {
  const guard = () => {
    if (!cfg.enabled) fail('长期记忆插件已被设置页关闭（enabled=false），请先在插件设置里开启。')
  }

  /**
   * 写入前的敏感信息检查。
   * block 模式下命中高风险内容直接拒绝；warn 模式返回一句提示（不含原值）用于结果展示。
   */
  const guardSensitive = (content) => {
    if (cfg.sensitiveGuard === 'off') return ''
    const scan = scanSensitive(content)
    if (scan.clean) return ''
    const detail = describeFindings(scan)
    if (cfg.sensitiveGuard === 'block' && scan.blocking) {
      fail(`正文里有疑似敏感信息，已拒绝写入：${detail}。这是模式匹配，可能误判；确实要存请先把这段值改写掉（例如只记“密码在某个密码管理器里”），或把设置项 sensitiveGuard 改成 warn。`)
    }
    return detail
  }

  const saveTool = defineTool({
    name: 'memory_save',
    description:
      '把一条值得跨会话保留的信息写入本机长期记忆库（SQLite）。日常模式只能写日常库，生产模式只能写生产库；生产库默认多层加密，日常库默认轻度加密。适合保存：用户偏好、重要决定、可复用经验、未完成待办、稳定事实。不要把临时闲聊、一次性结果、密码/验证码/密钥写进去。保存前不确定是否已有可先 memory_search。',
    parameters: {
      content: { type: 'string', description: '记忆正文。要自包含：对象 + 结论/约定 + 必要时间。只带附件时也可以留空。' },
      attachments: { type: 'array', description: '要一起保存的文件/图片。每项给本地路径；可指定 name/mime。', items: { type: 'object', additionalProperties: false, properties: { path: { type: 'string', required: true }, name: { type: 'string' }, mime: { type: 'string' } } } },
      kind: { type: 'string', enum: KINDS, description: '类型：fact/preference/decision/lesson/todo/event。' },
      tags: { type: 'array', items: { type: 'string' }, description: '短标签，最多 12 个。' },
      importance: { type: 'integer', description: '重要度 1-5；省略时按模式（日常 3 / 生产 4）。' },
      confidence: { type: 'integer', description: '置信度 1-5（默认 3）。低置信记忆不会自动召回。' },
      pinned: { type: 'boolean', description: '置顶：排序加成、裁剪保护，但不会绕过低可信提示。' },
      muted: { type: 'boolean', description: '静音：不自动召回，也不出现在 recap；手动搜索仍可看到。' },
      reviewInDays: { type: 'number', description: '多少天后提醒复核（写入 reviewAt）。' },
      library: { type: 'string', description: '目标库名或 id（必须是当前模式、AI 可用的库）。省略时用当前模式默认库。' },
      mode: { type: 'string', enum: MODES, description: '兼容旧参数；必须等于当前模式，否则拒绝（严格模式隔离）。' },
      expiresInDays: { type: 'number', description: '多少天后过期，必须大于 0；省略=永不过期。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'integer', required: true },
          duplicate: { type: 'boolean', required: true },
          similarity: { type: 'number', required: true },
          kind: { type: 'string', required: true },
          mode: { type: 'string', required: true },
          library: { type: 'string', required: true },
          encrypted: { type: 'boolean', required: true },
          layers: { type: 'integer', required: true },
          importance: { type: 'integer', required: true },
          confidence: { type: 'integer', required: true },
          pinned: { type: 'boolean', required: true },
          muted: { type: 'boolean', required: true },
          reviewAt: { type: 'integer', required: true },
          tags: { type: 'array', items: { type: 'string' }, required: true },
          attachments: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: { id: { type: 'integer', required: true }, name: { type: 'string', required: true }, mime: { type: 'string', required: true }, size: { type: 'integer', required: true }, sha256: { type: 'string', required: true } } } },
          total: { type: 'integer', required: true },
          sensitive: { type: 'string', required: true },
        },
      },
      render(args, value) {
        const label = KIND_LABELS[value.kind] ?? value.kind
        const warn = value.sensitive ? `\n⚠️ 敏感信息提示：${value.sensitive}。已按设置保存，请尽快核实这条是否该留在记忆里。` : ''
        const tags = value.tags.length > 0 ? `，标签 #${value.tags.join(' #')}` : ''
        const enc = value.encrypted ? `，加密 ${value.layers} 层` : '，明文'
        if (value.duplicate) {
          const how = value.similarity >= 1 ? '相同' : `相近（相似度 ${value.similarity.toFixed(2)}）`
          return [{ type: 'text', text: `已存在${how}记忆 #${value.id}（库“${value.library}”·${label}）。已合并标签${tags}并保留更高重要度 ${value.importance}。${warn}` }]
        }
        return [{ type: 'text', text: `已记住 #${value.id}（库“${value.library}”·${label}${enc}，重要度 ${value.importance}${tags}）。当前模式共 ${value.total} 条可用记忆。${warn}` }]
      },
    },
    async execute(args, exec) {
      guard()
      if (exec?.signal?.aborted) fail('调用已取消')
      if (args.mode !== undefined && args.mode !== cfg.mode) {
        fail(`当前是${MODE_LABELS[cfg.mode]}，不能把记忆写入${MODE_LABELS[args.mode]}的库（严格模式隔离）`)
      }
      const store = getStore()
      const library = resolveSaveLibrary(store, cfg, args.library)
      const effective = effectiveConfig(cfg)
      const rawAttachments = Array.isArray(args.attachments) ? args.attachments : []
      if (rawAttachments.length > cfg.maxAttachmentsPerMemory) fail('附件太多：' + rawAttachments.length + '，上限 ' + cfg.maxAttachmentsPerMemory)
      const attachments = rawAttachments.map((item) => {
        if (typeof item?.path !== 'string' || item.path.trim() === '') fail('附件缺少 path')
        const path = resolve(item.path)
        let info
        try { info = lstatSync(path) } catch (error) { fail('读不到附件：' + path + '（' + (error instanceof Error ? error.message : String(error)) + '）') }
        if (!info.isFile()) fail('附件不是普通文件：' + path)
        if (info.size > cfg.maxAttachmentBytes) fail('附件 ' + basename(path) + ' 超过 ' + cfg.maxAttachmentBytes + ' 字节上限')
        return { path, name: String(item.name ?? basename(path)).slice(0, 200), mime: String(item.mime ?? mimeOf(path)).slice(0, 100), data: readFileSync(path) }
      })
      let content = String(args.content ?? '').trim()
      if (content === '' && attachments.length === 0) fail('content 不能为空（或者给至少一个附件）')
      if (content === '') content = '附件：' + attachments.map((item) => item.name).join('、')
      if (content.length > cfg.maxContentChars) fail('content 太长（' + content.length + ' 字符），上限 ' + cfg.maxContentChars)
      const sensitiveNote = guardSensitive(content)
      const kind = args.kind ?? cfg.defaultKind
      if (!KINDS.includes(kind)) fail(`未知 kind：${kind}`)
      let tags = cleanTags(args.tags).filter((tag) => !tag.startsWith('mode:'))
      if (cfg.autoTagMode) tags = [...tags.slice(0, MAX_TAGS - 1), `mode:${library.mode}`]
      const importance = cleanImportance(args.importance, saveImportanceFor(cfg, library.mode))
      const confidence = args.confidence === undefined ? 3 : Math.max(1, Math.min(5, Math.round(args.confidence)))
      const pinned = args.pinned === true
      const muted = args.muted === true
      let reviewAt = null
      if (args.reviewInDays !== undefined) {
        if (typeof args.reviewInDays !== 'number' || !Number.isFinite(args.reviewInDays) || args.reviewInDays <= 0 || args.reviewInDays > 3650) fail('reviewInDays 必须大于 0 且不超过 3650')
        reviewAt = Date.now() + Math.round(args.reviewInDays * 86_400_000)
      }
      let expiresAt = null
      if (args.expiresInDays !== undefined) {
        if (typeof args.expiresInDays !== 'number' || !Number.isFinite(args.expiresInDays) || args.expiresInDays <= 0 || args.expiresInDays > 3650) {
          fail('expiresInDays 必须是大于 0 且不超过 3650 的数字（要立即删除请用 memory_forget）')
        }
        expiresAt = Date.now() + Math.round(args.expiresInDays * 86_400_000)
      }
      const saved = store.save({
        content,
        kind,
        tags,
        importance,
        confidence,
        pinned,
        muted,
        reviewAt,
        libraryId: library.id,
        mode: library.mode,
        expiresAt,
        attachments,
        dedupe: cfg.dedupe,
        similarityThreshold: cfg.similarityThreshold,
        source: 'tool',
      })
      store.prune(cfg.maxMemories, cfg.pruneProtectImportance)
      return {
        id: saved.id,
        duplicate: saved.duplicate,
        similarity: saved.similarity,
        kind: saved.kind,
        mode: saved.mode ?? library.mode,
        library: saved.library ?? library.name,
        encrypted: saved.enc === true,
        layers: saved.layers ?? 0,
        importance: saved.importance,
        confidence: saved.confidence ?? confidence,
        pinned: saved.pinned === true,
        muted: saved.muted === true,
        reviewAt: saved.reviewAt ?? reviewAt ?? 0,
        tags: saved.tags,
        total: modeTotal(store, cfg),
        sensitive: sensitiveNote,
        attachments: saved.attachments ?? [],
      }
    },
  })

  const searchTool = defineTool({
    name: 'memory_search',
    description:
      '在当前模式的 AI 可用库里做本地混合检索：BGE 语义分 + 关键词分按 semanticWeight 合成一个混合分（默认 0.65/0.35），不是先按关键词筛再用语义重排。日常模式只搜日常库，生产模式只搜生产库。query 留空=最近记忆；minScore 默认 0.4，挡住大量弱相关结果。返回的 id 可用于 memory_update / memory_forget。',
    parameters: {
      query: { type: 'string', description: '中文关键词 2-4 个效果最好；留空=浏览最近记忆。' },
      kind: { type: 'string', enum: KINDS, description: '只看某一类（可选）。' },
      mode: { type: 'string', enum: MODES, description: '兼容旧参数；必须等于当前模式，否则拒绝。' },
      library: { type: 'string', description: '库名、库 id 或 all（默认当前模式所有 AI 可用库）。' },
      tags: { type: 'array', items: { type: 'string' }, description: '包含任意一个标签（可选）。' },
      minImportance: { type: 'integer', description: '最低重要度 0-5（可选）。' },
      limit: { type: 'integer', description: '返回条数 1-50。' },
      minScore: { type: 'number', description: '混合分门槛 0-1（可选，默认 0.4）。' },
      minConfidence: { type: 'integer', description: '最低置信度 1-5（默认 0=不过滤）。' },
      includeMuted: { type: 'boolean', description: '是否包含静音记忆（默认 false）。' },
      includeExpired: { type: 'boolean', description: '是否包含已过期（默认 false）。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          query: { type: 'string', required: true },
          count: { type: 'integer', required: true },
          candidates: { type: 'integer', required: true },
          libraries: { type: 'array', items: { type: 'string' }, required: true },
          matches: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'integer', required: true },
                content: { type: 'string', required: true },
                kind: { type: 'string', required: true },
                mode: { type: 'string', required: true },
                library: { type: 'string', required: true },
                encrypted: { type: 'boolean', required: true },
                layers: { type: 'integer', required: true },
                tags: { type: 'array', items: { type: 'string' }, required: true },
                importance: { type: 'integer', required: true },
                confidence: { type: 'integer', required: true },
                pinned: { type: 'boolean', required: true },
                muted: { type: 'boolean', required: true },
                reviewAt: { type: 'integer', required: true },
                score: { type: 'number', required: true },
                matchedTerms: { type: 'integer', required: true },
                attachments: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: { id: { type: 'integer', required: true }, name: { type: 'string', required: true }, mime: { type: 'string', required: true }, size: { type: 'integer', required: true } } } },
                phraseHit: { type: 'boolean', required: true },
                hits: { type: 'integer', required: true },
                createdAt: { type: 'integer', required: true },
                updatedAt: { type: 'integer', required: true },
                expiresAt: { type: 'integer', required: true },
              },
            },
          },
        },
      },
      render(args, value) {
        if (value.count === 0) return [{ type: 'text', text: value.query.trim() === '' ? '当前模式的库里还没有记忆。' : `没有找到与“${value.query}”相关的记忆（候选 ${value.candidates} 条）。` }]
        const header = value.query.trim() === '' ? `最近 ${value.count} 条记忆：` : `找到 ${value.count} 条相关记忆（库：${value.libraries.join('、')}）：`
        return [{ type: 'text', text: `${header}\n${value.matches.map((row) => line(row)).join('\n')}` }]
      },
    },
    async execute(args, exec) {
      guard()
      if (exec?.signal?.aborted) fail('调用已取消')
      if (args.mode !== undefined && args.mode !== cfg.mode) fail(`当前是${MODE_LABELS[cfg.mode]}，只能检索${MODE_LABELS[cfg.mode]}的库（严格模式隔离）`)
      const store = getStore()
      const libraries = resolveSearchLibraries(store, cfg, args.library)
      if (libraries.length === 0) fail('当前模式没有 AI 可用的库')
      const query = String(args.query ?? '').trim()
      if (query.length > 500) fail('query 太长，请不超过 500 字符')
      const limit = cleanLimit(args.limit, cfg.searchDefaultLimit)
      const minScore = args.minScore === undefined ? cfg.searchMinScore : Math.max(0, Math.min(1, Number(args.minScore)))
      const minImportance = args.minImportance === undefined ? 0 : Math.max(0, Math.min(5, Math.round(Number(args.minImportance))))
      const minConfidence = args.minConfidence === undefined ? 0 : Math.max(0, Math.min(5, Math.round(Number(args.minConfidence))))
      const extraTerms = [...new Set([...(cfg.synonymExpansion ? synonymTerms(query, cfg.synonyms) : []), ...aliasTerms(query)])]
      let semanticScores = null
      if (cfg.semanticSearch === 'on' && query !== '') {
        const semanticIndex = await getSemanticIndex()
        if (semanticIndex !== null) {
          const semanticRows = store.allRows({ libraryIds: libraries.map((library) => library.id), kind: args.kind ?? null, tags: cleanTags(args.tags), minImportance, minConfidence, includeMuted: args.includeMuted === true, includeExpired: args.includeExpired === true })
          semanticScores = await semanticIndex.scores(query, semanticRows)
        }
      }
      const result = store.search({
        semanticScores,
        semanticWeight: cfg.semanticWeight,
        useTrained: cfg.useTrainedRanker,
        query,
        kind: args.kind ?? null,
        tags: cleanTags(args.tags),
        libraryIds: libraries.map((library) => library.id),
        minImportance,
        minConfidence,
        includeMuted: args.includeMuted === true,
        limit,
        minScore,
        fuzzy: cfg.fuzzySearch,
        includeExpired: args.includeExpired === true,
        mode: cfg.mode,
        modeBoost: cfg.modeTagBoost,
        pinnedBoost: cfg.pinnedBoost,
        extraTerms,
      })
      return {
        query,
        count: result.rows.length,
        candidates: result.total,
        libraries: libraries.map((library) => library.name),
        matches: result.rows.map((row) => ({
          id: row.id,
          content: truncate(row.content, 1200),
          kind: row.kind,
          mode: row.mode ?? '',
          library: row.library ?? '',
          encrypted: row.enc === true,
          layers: row.layers ?? 0,
          tags: row.tags,
          importance: row.importance,
          confidence: row.confidence ?? 3,
          pinned: row.pinned === true,
          muted: row.muted === true,
          reviewAt: row.reviewAt ?? 0,
          score: Number.isFinite(row.score) ? Math.round(row.score * 1000) / 1000 : 0,
          matchedTerms: row.matchedTerms ?? 0,
          attachments: store.attachmentsFor(row.id).map((item) => ({ id: item.id, name: item.name, mime: item.mime, size: item.size })),
          phraseHit: row.phraseHit === true,
          hits: row.hits,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
          expiresAt: row.expiresAt ?? 0,
        })),
      }
    },
  })

  const attachmentTool = defineTool({
    name: 'memory_attachment',
    description:
      '把一条记忆的附件（文件/图片）解密写回本地，返回文件路径。拿到路径后，图片可用图片读取工具打开，文本/PDF 可用文件读取工具打开。只能取当前模式、AI 可用库里的附件。',
    parameters: {
      id: { type: 'integer', required: true, description: '附件 id（memory_search / memory_save 结果的 attachments[].id）。' },
      outputPath: { type: 'string', description: '可选：写到这个路径；省略则写到导出目录下的 attachments/。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'integer', required: true },
          memoryId: { type: 'integer', required: true },
          name: { type: 'string', required: true },
          mime: { type: 'string', required: true },
          size: { type: 'integer', required: true },
          path: { type: 'string', required: true },
        },
      },
      render(args, value) {
        return [{ type: 'text', text: `附件 #${value.id}（${value.name}，${value.mime}，${formatBytes(value.size)}）已写到：${value.path}` }]
      },
    },
    async execute(args, exec) {
      guard()
      if (exec?.signal?.aborted) fail('调用已取消')
      const store = getStore()
      const attachment = store.getAttachment(args.id)
      if (attachment === null) fail('附件不存在')
      const meta = store.metaOf(attachment.memoryId)
      if (meta === null || meta.mode !== cfg.mode) fail('只能取当前模式的记忆附件（严格模式隔离）')
      const allowed = allowedLibraries(store, cfg).some((library) => library.id === meta.libraryId)
      if (!allowed) fail('这个库不在当前模式的 AI 可用名单里')
      const safe = String(attachment.name).replace(/[\\/:*?"<>|\u0000-\u001f]/gu, '_').slice(0, 120) || 'attachment'
      const dir = args.outputPath ? dirname(resolve(args.outputPath)) : join(cfg.exportDir, 'attachments')
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      let path = args.outputPath ? resolve(args.outputPath) : join(dir, String(attachment.id) + '-' + safe)
      if (existsSync(path)) path = join(dir, String(attachment.id) + '-' + Date.now() + '-' + safe)
      writeFileSync(path, attachment.data, { mode: 0o600 })
      return { id: attachment.id, memoryId: attachment.memoryId, name: attachment.name, mime: attachment.mime, size: attachment.size, path }
    },
  })

  const updateTool = defineTool({
    name: 'memory_update',
    description:
      '修改一条已有记忆（按 id）。只更新传入字段；改正文或换库会按目标库的加密层数重新加密。日常/生产不能跨模式换库。不要用 memory_save 重复保存同一条。',
    parameters: {
      id: { type: 'integer', required: true, description: '要修改的记忆 id。' },
      content: { type: 'string', description: '新的正文（会重新加密）。' },
      kind: { type: 'string', enum: KINDS, description: '新的类型。' },
      tags: { type: 'array', items: { type: 'string' }, description: '新的标签集合（整体替换）。' },
      importance: { type: 'integer', description: '新的重要度 1-5。' },
      confidence: { type: 'integer', description: '新的置信度 1-5。' },
      pinned: { type: 'boolean', description: '置顶/取消置顶。' },
      muted: { type: 'boolean', description: '静音/取消静音。' },
      reviewInDays: { type: 'number', description: '多少天后复核（大于 0）。' },
      library: { type: 'string', description: '换到当前模式、AI 可用的另一个库。' },
      mode: { type: 'string', enum: MODES, description: '兼容旧参数；必须等于当前模式。' },
      clearExpiry: { type: 'boolean', description: 'true=永不过期。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'integer', required: true },
          fields: { type: 'array', items: { type: 'string' }, required: true },
          library: { type: 'string', required: true },
          total: { type: 'integer', required: true },
          sensitive: { type: 'string', required: true },
        },
      },
      render(args, value) {
        if (value.fields.length === 0) return [{ type: 'text', text: `记忆 #${value.id} 没有变化。` }]
        const warn = value.sensitive ? `\n⚠️ 敏感信息提示：${value.sensitive}。已按设置保存。` : ''
        return [{ type: 'text', text: `已更新记忆 #${value.id} 的 ${value.fields.join('、')}（库“${value.library}”）。当前模式共 ${value.total} 条可用记忆。${warn}` }]
      },
    },
    async execute(args, exec) {
      guard()
      if (exec?.signal?.aborted) fail('调用已取消')
      if (!Number.isInteger(args.id) || args.id <= 0) fail('id 必须是正整数')
      if (args.mode !== undefined && args.mode !== cfg.mode) fail('不能跨模式修改（严格模式隔离）')
      const store = getStore()
      const meta = store.metaOf(args.id)
      if (meta === null) fail(`没有 id 为 ${args.id} 的记忆`)
      const allowed = new Set(modeLibraryIds(store, cfg))
      if (!allowed.has(meta.libraryId)) fail(`记忆 #${args.id} 属于库“${meta.library}”，不在当前模式 AI 可用范围内`)
      const patch = { id: args.id }
      let sensitiveNote = ''
      if (args.content !== undefined) {
        const content = String(args.content).trim()
        if (content === '') fail('content 不能为空')
        if (content.length > cfg.maxContentChars) fail(`content 太长，上限 ${cfg.maxContentChars}`)
        sensitiveNote = guardSensitive(content)
        patch.content = content
      }
      if (args.kind !== undefined) {
        if (!KINDS.includes(args.kind)) fail(`未知 kind：${args.kind}`)
        patch.kind = args.kind
      }
      if (args.tags !== undefined) patch.tags = cleanTags(args.tags)
      if (args.importance !== undefined) patch.importance = cleanImportance(args.importance)
      if (args.confidence !== undefined) patch.confidence = Math.max(1, Math.min(5, Math.round(args.confidence)))
      if (args.pinned !== undefined) patch.pinned = args.pinned === true
      if (args.muted !== undefined) patch.muted = args.muted === true
      if (args.reviewInDays !== undefined) patch.reviewInDays = args.reviewInDays
      if (args.library !== undefined) {
        const library = requireLibrary(store, cfg, args.library)
        patch.libraryId = library.id
      }
      if (args.clearExpiry === true) patch.clearExpiry = true
      if (Object.keys(patch).length === 1) fail('至少要修改一个字段（content / kind / tags / importance / library / clearExpiry）')
      const result = store.update(patch)
      if (result === null) fail(`更新失败：目标库不存在`)
      const updated = store.get(args.id)
      return { id: result.id, fields: result.fields, library: updated?.library ?? meta.library, total: modeTotal(store, cfg), sensitive: sensitiveNote }
    },
  })

  const forgetTool = defineTool({
    name: 'memory_forget',
    description: '永久删除一条或多条记忆（不可恢复）。只能删除当前模式、AI 可用库里的条目；删除前先用 memory_search 核对 id，用户明确要求时才删。',
    parameters: { ids: { type: 'array', items: { type: 'integer' }, required: true, description: '要删除的记忆 id 列表（1-50 个）。' } },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          removed: { type: 'integer', required: true },
          ids: { type: 'array', items: { type: 'integer' }, required: true },
          total: { type: 'integer', required: true },
        },
      },
      render(args, value) {
        return [{ type: 'text', text: `已删除 ${value.removed} 条记忆（#${value.ids.join(', #')}）。当前模式共 ${value.total} 条可用记忆。` }]
      },
    },
    async execute(args, exec) {
      guard()
      if (exec?.signal?.aborted) fail('调用已取消')
      if (!Array.isArray(args.ids) || args.ids.length === 0) fail('ids 至少包含一个 id')
      if (args.ids.length > 50) fail('一次最多删除 50 条')
      if (!args.ids.every((id) => Number.isInteger(id) && id > 0)) fail('ids 里只能放正整数')
      const store = getStore()
      const allowed = new Set(modeLibraryIds(store, cfg))
      for (const id of args.ids) {
        const meta = store.metaOf(id)
        if (meta !== null && !allowed.has(meta.libraryId)) fail(`记忆 #${id} 属于库“${meta.library}”，不在当前模式 AI 可用范围内`)
      }
      const result = store.forget(args.ids)
      return { removed: result.removed, ids: result.ids, total: modeTotal(store, cfg) }
    },
  })

  const statsTool = defineTool({
    name: 'memory_stats',
    description: '查看当前模式可用库的规模与分布：模式、结构版本、是否迁移、总条数、加密条数、库列表、类型/模式分布、热门标签、数据库大小。',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          currentMode: { type: 'string', required: true },
          schemaVersion: { type: 'integer', required: true },
          migrated: { type: 'boolean', required: true },
          total: { type: 'integer', required: true },
          encrypted: { type: 'integer', required: true },
          pinned: { type: 'integer', required: true },
          muted: { type: 'integer', required: true },
          dueReview: { type: 'integer', required: true },
          contentChars: { type: 'integer', required: true },
          dbPath: { type: 'string', required: true },
          dbBytes: { type: 'integer', required: true },
          expired: { type: 'integer', required: true },
          oldestAt: { type: 'integer', required: true },
          newestAt: { type: 'integer', required: true },
          byKind: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: { kind: { type: 'string', required: true }, count: { type: 'integer', required: true } } } },
          byMode: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: { mode: { type: 'string', required: true }, count: { type: 'integer', required: true } } } },
          byLibrary: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: { id: { type: 'integer', required: true }, name: { type: 'string', required: true }, mode: { type: 'string', required: true }, count: { type: 'integer', required: true }, allowedCount: { type: 'integer', required: true }, aiEnabled: { type: 'boolean', required: true }, encryptionLayers: { type: 'integer', required: true }, encrypted: { type: 'integer', required: true } } } },
          topTags: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: { tag: { type: 'string', required: true }, count: { type: 'integer', required: true } } } },
        },
      },
      render(args, value) {
        const kinds = value.byKind.map((row) => `${KIND_LABELS[row.kind] ?? row.kind} ${row.count}`).join(' / ') || '空'
        const libs = value.byLibrary.map((row) => `${row.name}(${row.allowedCount}/${row.count}${row.encryptionLayers ? `·${row.encryptionLayers}层` : ''})`).join('、') || '空'
        const tags = value.topTags.map((row) => `#${row.tag}(${row.count})`).join(' ') || '无'
        return [{
          type: 'text',
          text: `当前模式：${MODE_LABELS[value.currentMode] ?? value.currentMode}\n可用库：${libs}\n记忆：${value.total} 条（加密 ${value.encrypted}，置顶 ${value.pinned}，静音 ${value.muted}，待复核 ${value.dueReview}；${value.contentChars} 字符，${formatBytes(value.dbBytes)}，结构 v${value.schemaVersion}${value.migrated ? '，已迁移' : ''}）\n类型：${kinds}\n热门标签：${tags}\n数据库：${value.dbPath}`,
        }]
      },
    },
    async execute(_args, exec) {
      guard()
      if (exec?.signal?.aborted) fail('调用已取消')
      const store = getStore()
      const ids = modeLibraryIds(store, cfg)
      const stats = store.stats(Date.now(), ids)
      return {
        currentMode: cfg.mode,
        schemaVersion: stats.schemaVersion,
        migrated: stats.migrated,
        total: stats.total,
        encrypted: stats.encrypted,
        pinned: stats.pinned,
        muted: stats.muted,
        dueReview: stats.dueReview,
        contentChars: stats.contentChars,
        dbPath: stats.dbPath,
        dbBytes: stats.dbBytes,
        expired: stats.expired,
        oldestAt: stats.oldestAt ?? 0,
        newestAt: stats.newestAt ?? 0,
        byKind: stats.byKind,
        byMode: stats.byMode,
        byLibrary: stats.byLibrary,
        topTags: stats.topTags,
      }
    },
  })

  const recapTool = defineTool({
    name: 'memory_recap',
    description: '回顾当前模式可用库里的重要记忆：置顶优先，其次重要度、置信度、更新时间；排除静音与过期。用户说“帮我回顾/最近记了什么”时使用。',
    parameters: {
      limit: { type: 'integer', description: '条数 1-50，默认 12。' },
      library: { type: 'string', description: '库名/id 或 all（默认当前模式全部 AI 可用库）。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          count: { type: 'integer', required: true },
          mutedHidden: { type: 'integer', required: true },
          items: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'integer', required: true },
                library: { type: 'string', required: true },
                kind: { type: 'string', required: true },
                content: { type: 'string', required: true },
                importance: { type: 'integer', required: true },
                confidence: { type: 'integer', required: true },
                pinned: { type: 'boolean', required: true },
                updatedAt: { type: 'integer', required: true },
              },
            },
          },
        },
      },
      render(args, value) {
        const muted = value.mutedHidden > 0 ? `\n（另有 ${value.mutedHidden} 条静音记忆未列出；需要时用 memory_search 并带 includeMuted 查看）` : ''
        if (value.count === 0) return [{ type: 'text', text: `没有可回顾的记忆。${muted}` }]
        return [{ type: 'text', text: value.items.map((row) => `${row.pinned ? '📌 ' : ''}#${row.id} [${row.library}·${KIND_LABELS[row.kind] ?? row.kind}·重要度${row.importance}·置信${row.confidence}] ${truncate(row.content.replace(/\s+/gu, ' '), 160)}`).join('\n') + muted }]
      },
    },
    async execute(args, exec) {
      guard()
      if (exec?.signal?.aborted) fail('调用已取消')
      const store = getStore()
      const libraries = resolveSearchLibraries(store, cfg, args.library)
      if (libraries.length === 0) fail('当前模式没有 AI 可用的库')
      const limit = args.limit === undefined ? 12 : Math.max(1, Math.min(50, Math.round(args.limit)))
      const recapLibraryIds = libraries.map((library) => library.id)
      const rows = store.recap(recapLibraryIds, limit)
      const mutedHidden = store.stats(Date.now(), recapLibraryIds).muted
      return {
        count: rows.length,
        mutedHidden,
        items: rows.map((row) => ({
          id: row.id,
          library: row.library ?? '',
          kind: row.kind,
          content: truncate(row.content, 600),
          importance: row.importance,
          confidence: row.confidence ?? 3,
          pinned: row.pinned === true,
          updatedAt: row.updatedAt,
        })),
      }
    },
  })

  const exportTool = defineTool({
    name: 'memory_export',
    description: '把当前模式可用库的未过期记忆导出：markdown（人读）/json（其他软件直接解析，含明文）/huiwen（灰文：分层密文 + 64 字字符映射，需要配套 key 文件才能还原）。写到导出目录，返回路径、条数与大小。',
    parameters: {
      format: { type: 'string', enum: ['markdown', 'json', 'huiwen'], description: '导出格式，默认 json（可移植性最好）。markdown 与 json 都是**明文**，只有 huiwen 是密文。' },
      library: { type: 'string', description: '库名、库 id 或 all（默认当前模式全部 AI 可用库）。' },
      includeContent: { type: 'boolean', description: '是否把正文写进导出文件（默认 true）。markdown/json 是明文，设成 false 可只导出元数据、不带正文。' },
      includeAttachments: { type: 'boolean', description: 'JSON 导出是否带附件内容（base64，默认 false）。图片/文件较大，默认只导元数据。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
          count: { type: 'integer', required: true },
          bytes: { type: 'integer', required: true },
          format: { type: 'string', required: true },
          libraries: { type: 'array', items: { type: 'string' }, required: true },
          plaintext: { type: 'boolean', required: true },
          attachments: { type: 'integer', required: true },
        },
      },
      render(args, value) {
        const warn = value.plaintext ? '⚠️ 这是明文文件（导出即等于解密），请勿随意分享。' : '灰文是密文，需要配套 key 文件才能还原。'
        return [{ type: 'text', text: `已导出 ${value.count} 条记忆（${value.format}，库：${value.libraries.join('、') || '无'}）到 ${value.path}（${formatBytes(value.bytes)}）。${warn}` }]
      },
    },
    async execute(args, exec) {
      guard()
      if (exec?.signal?.aborted) fail('调用已取消')
      const store = getStore()
      const libraries = resolveSearchLibraries(store, cfg, args.library)
      if (libraries.length === 0) fail('当前模式没有 AI 可用的库')
      const format = args.format ?? 'json'
      if (!['markdown', 'json', 'huiwen'].includes(format)) fail('format 只能是 markdown / json / huiwen')
      const rows = store.exportRows(Date.now(), libraries.map((library) => library.id))
      const includeContent = args.includeContent !== false
      const includeAttachments = args.includeAttachments === true
      if (includeAttachments) {
        for (const row of rows) {
          row.attachments = (row.attachments ?? []).map((item) => {
            const data = store.getAttachment(item.id)
            return { ...item, data: data?.data.toString('base64') ?? '' }
          })
        }
      }
      const attachmentCount = rows.reduce((sum, row) => sum + (row.attachments?.length ?? 0), 0)
      const now = Date.now()
      let content
      let count = rows.length
      if (format === 'huiwen') {
        if (!cfg.encryptionEnabled) fail('加密已关闭，不能导出灰文')
        const master = loadOrCreateKey(cfg.keyPath, { create: false })
        const payload = huiwenPayload({ rows, master, layerFor: (row) => layerForRow(cfg, row), now })
        content = payload.content
        count = payload.count
        if (count === 0) fail('没有可加密导出的记忆（加密层数为 0）')
      } else if (format === 'markdown') {
        content = markdownPayload({ rows, now, includeContent })
      } else {
        content = jsonPayload({ rows, libraries, now, includeContent })
      }
      const written = writeExportFile({ dir: cfg.exportDir, format, content, now, prefix: format === 'huiwen' ? 'memory-huiwen' : 'memory' })
      return { path: written.path, count, bytes: written.bytes, format, libraries: libraries.map((library) => library.name), plaintext: format !== 'huiwen', attachments: attachmentCount }
    },
  })

  const libraryTool = defineTool({
    name: 'memory_library',
    description: '管理记忆库：list 列出全部库；create 新建（受日常/生产各 50 个上限约束）；update 改名/改模式/改加密层数/开关 AI 访问；delete 删除（需 confirm=true；库非空时还要 force=true）。库是日常/生产隔离的，记忆不会跨模式混用。',
    parameters: {
      action: { type: 'string', enum: ['list', 'create', 'update', 'delete'], required: true },
      name: { type: 'string', description: '目标库名或 id（update/delete 必填）。' },
      newName: { type: 'string', description: '新库名（update）。' },
      mode: { type: 'string', enum: MODES, description: '库模式（create 默认当前模式；update 可改）。' },
      description: { type: 'string', description: '库描述（最多 200 字）。' },
      encryptionLayers: { type: 'integer', description: '该库加密层数 0-16；0=跟随模式默认。' },
      aiEnabled: { type: 'boolean', description: '是否允许 AI 访问。' },
      force: { type: 'boolean', description: 'delete 时连库内记忆一起删除。' },
      confirm: { type: 'boolean', description: 'delete 必须显式 true。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', required: true },
          libraries: { type: 'array', required: true, items: libSchema() },
          changed: { oneOf: [libSchema(), { type: 'null' }], required: true },
        },
      },
      render(args, value) {
        const lineText = value.libraries.map((library) => `${library.name}（${library.mode === 'production' ? '生产' : '日常'}，${library.count} 条，${library.encryptionLayers || '默认'}层，AI${library.aiEnabled ? '开' : '关'}）`).join('\n')
        return [{ type: 'text', text: `库列表（${value.libraries.length}）：\n${lineText}` }]
      },
    },
    async execute(args, exec) {
      guard()
      if (exec?.signal?.aborted) fail('调用已取消')
      const store = getStore()
      if (args.action === 'list') {
        return { action: 'list', libraries: store.libraries().map(libBrief), changed: null }
      }
      if (args.action === 'create') {
        if (args.name === undefined || String(args.name).trim() === '') fail('create 需要 name')
        const library = store.createLibrary({
          name: args.name,
          mode: args.mode ?? cfg.mode,
          description: args.description ?? '',
          encryptionLayers: args.encryptionLayers ?? 0,
          aiEnabled: args.aiEnabled !== false,
        })
        return { action: 'create', libraries: store.libraries().map(libBrief), changed: libBrief(library) }
      }
      if (args.action === 'update') {
        if (args.name === undefined) fail('update 需要 name')
        if (args.newName === undefined && args.mode === undefined && args.description === undefined && args.encryptionLayers === undefined && args.aiEnabled === undefined) fail('update 至少要改一个字段')
        const result = store.updateLibrary(args.name, {
          name: args.newName,
          mode: args.mode,
          description: args.description,
          encryptionLayers: args.encryptionLayers,
          aiEnabled: args.aiEnabled,
        })
        if (result === null) fail(`库不存在：${args.name}`)
        const changed = store.getLibrary(args.newName ?? args.name)
        return { action: 'update', libraries: store.libraries().map(libBrief), changed: changed === null ? null : libBrief(changed) }
      }
      if (args.action === 'delete') {
        if (args.name === undefined) fail('delete 需要 name')
        if (args.confirm !== true) fail('delete 需要 confirm=true（防止误删）')
        const result = store.deleteLibrary(args.name, { force: args.force === true })
        if (!result.deleted) fail(`库不存在：${args.name}`)
        return { action: 'delete', libraries: store.libraries().map(libBrief), changed: null }
      }
      fail(`未知 action：${args.action}`)
    },
  })

  const healthTool = defineTool({
    name: 'memory_health',
    description:
      '记忆健康检查（只读）：列出过期、静音、待复核、低置信、无标签、含疑似敏感信息的条目，以及近似重复（可能是冲突或冗余）的记忆对。用户问“库里有没有问题/该清理了吗”，或想定期体检时用。不做语义判断，只按可判定规则统计。',
    parameters: {
      library: { type: 'string', description: '库名、库 id 或 all（默认当前模式全部 AI 可用库）。' },
      duplicateThreshold: { type: 'number', description: '近似重复门槛 0.5-0.99，默认 0.6。越接近 1 越严格。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          scanned: { type: 'integer', required: true },
          healthy: { type: 'boolean', required: true },
          issues: { type: 'integer', required: true },
          expired: { type: 'array', items: { type: 'integer' }, required: true },
          muted: { type: 'array', items: { type: 'integer' }, required: true },
          dueReview: { type: 'array', items: { type: 'integer' }, required: true },
          lowConfidence: { type: 'array', items: { type: 'integer' }, required: true },
          untagged: { type: 'array', items: { type: 'integer' }, required: true },
          sensitive: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'integer', required: true },
                blocking: { type: 'boolean', required: true },
                findings: { type: 'string', required: true },
                preview: { type: 'string', required: true },
              },
            },
          },
          duplicates: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                a: { type: 'integer', required: true },
                b: { type: 'integer', required: true },
                similarity: { type: 'number', required: true },
                hint: { type: 'string', required: true },
              },
            },
          },
        },
      },
      render(args, value) {
        const lines = [summarizeHealth(value)]
        for (const item of value.sensitive.slice(0, 5)) lines.push(`- #${item.id} 敏感信息（${item.blocking ? '高风险' : '提示'}）：${item.findings} ｜ ${item.preview}`)
        for (const pair of value.duplicates.slice(0, 5)) lines.push(`- #${pair.a} 与 #${pair.b} 相似度 ${pair.similarity}：${pair.hint}`)
        if (value.duplicates.length > 5) lines.push(`…另有 ${value.duplicates.length - 5} 对近似重复`)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args, exec) {
      guard()
      if (exec?.signal?.aborted) fail('调用已取消')
      const store = getStore()
      const libraries = resolveSearchLibraries(store, cfg, args.library)
      if (libraries.length === 0) fail('当前模式没有 AI 可用的库')
      const threshold = args.duplicateThreshold === undefined ? undefined : Math.max(0.5, Math.min(0.99, args.duplicateThreshold))
      const rows = store.exportRows(Date.now(), libraries.map((library) => library.id))
      const report = buildHealthReport({ rows, duplicateThreshold: threshold ?? 0.6 })
      return {
        scanned: report.scanned,
        healthy: report.healthy,
        issues: report.issues,
        expired: report.expired,
        muted: report.muted,
        dueReview: report.dueReview,
        lowConfidence: report.lowConfidence,
        untagged: report.untagged,
        sensitive: report.sensitive,
        duplicates: report.duplicates,
      }
    },
  })

  return [saveTool, searchTool, attachmentTool, updateTool, forgetTool, statsTool, recapTool, exportTool, libraryTool, healthTool]
}
