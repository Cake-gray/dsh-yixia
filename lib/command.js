/**
 * 人工斜杠命令 `/memory`（人类入口，可访问所有库，不受 AI 授权限制）：
 *   stats / list / search / forget / export / mode / lib / encrypt / key / help
 *
 * AI 的严格模式隔离只约束模型工具；用户可以在这里查看/导出全部日常库与生产库。
 */

import { keyId, loadOrCreateKey } from './crypto.js'
import { huiwenPayload, jsonPayload, markdownPayload, writeExportFile } from './export.js'
import { MODE_LABELS, MODES, effectiveConfig } from './config.js'
import { KIND_LABELS } from './search.js'
import { isoOf, synonymTerms, truncate } from './text.js'

const USAGE = [
  '用法：',
  '  /memory stats                 统计、库列表、当前模式',
  '  /memory list [n]              最近 n 条（全部库，默认 10）',
  '  /memory recap [n]             回顾：置顶/重要/待复核（默认 12）',
  '  /memory search <关键词>        检索（全部库）',
  '  /memory forget <id>           删除一条（不可恢复）',
  '  /memory export [md|json|huiwen] [库名]  导出（默认全部库、json）',
  '  /memory mode                  查看当前模式与生效参数',
  '  /memory mode daily|production 切换模式',
  '  /memory lib list              列出所有库',
  '  /memory lib create <名字> [daily|production]  新建库',
  '  /memory lib delete <名字> confirm   删除空库（有记忆时拒绝）',
  '  /memory encrypt               把明文旧记忆加密（按各库层数）',
  '  /memory key                   查看 key 文件路径、指纹、平台',
  '  /memory check                 数据库完整性检查',
  '  /memory backup [目录]          备份数据库与 key（默认 <DSH_HOME>/memory/backups）',
  '  /memory help                  帮助',
].join('\n')

function line(row, max = 160) {
  const label = KIND_LABELS[row.kind] ?? row.kind
  const mode = row.mode ? `${MODE_LABELS[row.mode] ?? row.mode}·` : ''
  const library = row.library ? `${row.library}·` : ''
  const tags = row.tags.length > 0 ? ` #${row.tags.join(' #')}` : ''
  const enc = row.enc ? `🔒${row.layers}` : ''
  const flags = `${row.pinned ? '📌' : ''}${row.muted ? '🔇' : ''}`
  return `#${row.id} [${mode}${library}${label}·${row.importance}·置信${row.confidence ?? 3}${enc ? '·' + enc : ''}] ${flags}${truncate(String(row.content).replace(/\s+/gu, ' '), max)}${tags}`
}

function bytes(value) {
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${(value / 1024 / 1024).toFixed(2)} MB`
}

function modeSummary(cfg) {
  const effective = effectiveConfig(cfg)
  return [
    `当前模式：${MODE_LABELS[cfg.mode] ?? cfg.mode}`,
    `召回：${effective.everyTurn ? '每轮' : '仅会话首轮'}，最多 ${effective.limit} 条，门槛 ${effective.minScore}，字符上限 ${effective.maxChars}，会话预算 ${cfg.recallSessionBudget} 字符，强信号 >= ${cfg.recallMinMatchedTerms} 个词`,
    `类型：${effective.kinds.map((kind) => KIND_LABELS[kind] ?? kind).join('/')}；最低重要度 ${effective.minImportance}；保存默认重要度 ${effective.saveImportance}`,
    '日常模式只用日常库；生产模式只用生产库（严格隔离）。',
    '切换：/memory mode daily 或 /memory mode production',
  ].join('\n')
}

function libLine(library) {
  return `${library.name}（${library.mode === 'production' ? '生产' : '日常'}，${library.count} 条，${library.encryptionLayers || '默认'}层，AI${library.aiEnabled ? '开' : '关'}）`
}

async function exportAll(store, cfg, format, ref) {
  const libraries = ref && ref !== 'all' ? [store.getLibrary(ref)].filter(Boolean) : store.libraries()
  if (libraries.length === 0) throw new Error(`库不存在：${ref}`)
  const ids = libraries.map((library) => library.id)
  const rows = store.exportRows(Date.now(), ids)
  const now = Date.now()
  let content
  let count = rows.length
  if (format === 'huiwen') {
    if (!cfg.encryptionEnabled) throw new Error('加密已关闭，不能导出灰文')
    const master = loadOrCreateKey(cfg.keyPath, { create: false })
    const payload = huiwenPayload({ rows, master, layerFor: (row) => (cfg.encryptionEnabled ? cfg.layersFor(row.libraryMode, row.libraryEncryptionLayers) : 0), now })
    content = payload.content
    count = payload.count
    if (count === 0) throw new Error('没有可加密导出的记忆')
  } else if (format === 'markdown') {
    content = markdownPayload({ rows, now })
  } else {
    content = jsonPayload({ rows, libraries, now })
  }
  const written = writeExportFile({ dir: cfg.exportDir, format, content, now, prefix: 'memory' })
  return { ...written, count, format }
}

/**
 * 注册 /memory 命令。
 * @param {object} ctx
 * @param {{getStore:() => import('./store.js').MemoryStore, cfg: ReturnType<import('./config.js').liveConfig>}} deps
 */
export function registerMemoryCommand(ctx, { getStore, cfg }) {
  return ctx.commands.register({
    name: 'memory',
    description: '长期记忆：统计、搜索、导出、模式/库管理、加密',
    input: { hint: 'stats | list [n] | search <关键词> | export [md|json|huiwen] [库] | mode [daily|production] | lib list|create|delete | encrypt | key' },
    async handler(invocation) {
      if (!cfg.enableCommands) return { kind: 'error', text: '/memory 命令已在插件设置里关闭（enableCommands=false）。' }
      if (!cfg.enabled) return { kind: 'error', text: '长期记忆插件已被设置页关闭（enabled=false）。' }
      const raw = String(invocation?.rawInput ?? '').trim()
      const [sub = 'stats', ...rest] = raw === '' ? ['stats'] : raw.split(/\s+/u)
      const keyword = rest.join(' ').trim()
      try {
        const store = getStore()
        switch (sub.toLowerCase()) {
          case 'help':
          case '?':
            return { kind: 'success', text: USAGE }
          case 'mode': {
            const target = (rest[0] ?? '').toLowerCase()
            if (target === '') return { kind: 'success', text: modeSummary(cfg) }
            if (!MODES.includes(target)) return { kind: 'error', text: `未知模式：${rest[0]}（只能是 daily 或 production）` }
            if (target === cfg.mode) return { kind: 'success', text: `已经是${MODE_LABELS[target]}。\n\n${modeSummary(cfg)}` }
            const settings = ctx.get?.('settings')
            if (settings === undefined || typeof settings.update !== 'function') return { kind: 'error', text: '设置服务不可用，请到插件设置页修改 mode。' }
            await settings.update('yixia', { mode: target })
            return { kind: 'success', text: `已切换到${MODE_LABELS[target]}。\n\n${modeSummary(cfg)}` }
          }
          case 'stats': {
            const stats = store.stats()
            const kinds = stats.byKind.map((row) => `${KIND_LABELS[row.kind] ?? row.kind} ${row.count}`).join(' / ') || '空'
            const tags = stats.topTags.map((row) => `#${row.tag}(${row.count})`).join(' ') || '无'
            return {
              kind: 'success',
              text: [
                `当前模式：${MODE_LABELS[cfg.mode] ?? cfg.mode}`,
                `记忆：${stats.total} 条（加密 ${stats.encrypted}，置顶 ${stats.pinned}，静音 ${stats.muted}，待复核 ${stats.dueReview}；${stats.contentChars} 字符，${bytes(stats.dbBytes)}，结构 v${stats.schemaVersion}）`,
                `库（${store.libraries().length}）：${store.libraries().map(libLine).join('；') || '空'}`,
                `类型：${kinds}`,
                `热门标签：${tags}`,
                `文件：${stats.dbPath}`,
                `Key：${cfg.encryptionEnabled ? cfg.keyPath : '加密已关闭'}`,
                '',
                '更多：/memory lib list、/memory export json、/memory encrypt、/memory key',
              ].join('\n'),
            }
          }
          case 'lib': {
            const action = (rest[0] ?? 'list').toLowerCase()
            if (action === 'list') {
              return { kind: 'success', text: `共 ${store.libraries().length} 个库：\n${store.libraries().map(libLine).join('\n')}` }
            }
            if (action === 'create') {
              const name = rest[1]
              const mode = (rest[2] ?? cfg.mode).toLowerCase()
              if (!name) return { kind: 'error', text: '用法：/memory lib create <名字> [daily|production]' }
              const library = store.createLibrary({ name, mode, aiEnabled: true })
              return { kind: 'success', text: `已创建库“${library.name}”（${library.mode === 'production' ? '生产' : '日常'}）。` }
            }
            if (action === 'delete') {
              const name = rest[1]
              const confirm = rest[2] === 'confirm'
              if (!name) return { kind: 'error', text: '用法：/memory lib delete <名字> confirm' }
              if (!confirm) return { kind: 'error', text: '删除库必须显式带 confirm：/memory lib delete <名字> confirm' }
              const result = store.deleteLibrary(name, { force: false })
              if (!result.deleted) return { kind: 'error', text: `库不存在：${name}` }
              return { kind: 'success', text: `已删除库“${name}”。` }
            }
            return { kind: 'error', text: 'lib 子命令：list / create <名字> [模式] / delete <名字> confirm' }
          }
          case 'list': {
            const n = rest[0] === undefined ? 10 : Math.max(1, Math.min(50, Number.parseInt(rest[0], 10) || 10))
            const result = store.search({ query: '', limit: n, includeMuted: true })
            if (result.rows.length === 0) return { kind: 'success', text: '记忆库还是空的。' }
            return { kind: 'success', text: `最近 ${result.rows.length} 条：\n${result.rows.map((row) => line(row)).join('\n')}` }
          }
          case 'search': {
            if (keyword === '') return { kind: 'error', text: '请提供关键词：/memory search 火锅' }
            const result = store.search({ query: keyword, limit: 10, fuzzy: cfg.fuzzySearch, includeMuted: true, mode: cfg.mode, modeBoost: cfg.modeTagBoost, pinnedBoost: cfg.pinnedBoost, useTrained: cfg.useTrainedRanker, extraTerms: cfg.synonymExpansion ? synonymTerms(keyword, cfg.synonyms) : [] })
            if (result.rows.length === 0) return { kind: 'success', text: `没有找到与“${keyword}”相关的记忆（候选 ${result.total} 条）。` }
            return { kind: 'success', text: `找到 ${result.rows.length} 条：\n${result.rows.map((row) => line(row)).join('\n')}` }
          }
          case 'forget': {
            const id = Number.parseInt(rest[0] ?? '', 10)
            if (!Number.isInteger(id) || id <= 0) return { kind: 'error', text: '请提供要删除的 id：/memory forget 12' }
            const result = store.forget([id])
            if (result.removed === 0) return { kind: 'error', text: `没有 id 为 ${id} 的记忆。` }
            return { kind: 'success', text: `已删除记忆 #${id}。当前共 ${store.count()} 条。` }
          }
          case 'recap': {
            const n = rest[0] === undefined ? 12 : Math.max(1, Math.min(50, Number.parseInt(rest[0], 10) || 12))
            const rows = store.recap(null, n)
            if (rows.length === 0) return { kind: 'success', text: '没有可回顾的记忆。' }
            return { kind: 'success', text: `回顾（${rows.length} 条）：\n${rows.map((row) => line(row)).join('\n')}` }
          }
          case 'export': {
            const format = (rest[0] ?? 'json').toLowerCase()
            const normalized = format === 'md' ? 'markdown' : format
            if (!['markdown', 'json', 'huiwen'].includes(normalized)) return { kind: 'error', text: '格式只能是 md、json 或 huiwen。' }
            const result = await exportAll(store, cfg, normalized, rest[1])
            return { kind: 'success', text: `已导出 ${result.count} 条记忆（${normalized}，${bytes(result.bytes)}）到：\n${result.path}` }
          }
          case 'encrypt': {
            if (!cfg.encryptionEnabled) return { kind: 'error', text: '加密已在设置里关闭。' }
            const count = store.encryptLegacy()
            return { kind: 'success', text: count === 0 ? '没有需要加密的明文记忆。' : `已把 ${count} 条明文记忆按各库层数加密。` }
          }
          case 'check': {
            const issues = store.integrity()
            const ok = issues.length === 1 && issues[0] === 'ok'
            const stats = store.stats()
            return { kind: ok ? 'success' : 'error', text: [
              ok ? '数据库完整性：ok' : '数据库完整性异常：' + issues.join('; '),
              `结构版本：v${stats.schemaVersion}，迁移：${stats.migrated ? '是' : '否'}`,
              `加密：${stats.encrypted}/${stats.total} 条；置顶 ${stats.pinned}；静音 ${stats.muted}`,
              `平台：${process.platform} / Node ${process.version}`,
              `Key 文件：${cfg.encryptionEnabled ? cfg.keyPath : '加密已关闭'}`,
              stats.backupPath ? `最近迁移备份：${stats.backupPath}` : '最近迁移备份：无',
            ].join('\n') }
          }
          case 'backup': {
            const dir = rest[0] ?? cfg.backupDirResolved
            const result = store.backupTo(dir)
            return { kind: 'success', text: `已备份数据库（${bytes(result.bytes)}）：\n${result.dbPath}${result.keyPath ? `\n已复制 key：${result.keyPath}` : '\n未复制 key（加密关闭或 key 不存在）'}` }
          }
          case 'key': {
            if (!cfg.encryptionEnabled) return { kind: 'success', text: '加密已关闭（encryptionEnabled=false）。' }
            const master = loadOrCreateKey(cfg.keyPath, { create: false })
            return {
              kind: 'success',
              text: [
                `Key 文件：${cfg.keyPath}`,
                `Key 指纹：${keyId(master)}`,
                `平台：${process.platform} / Node ${process.version}`,
                `权限：POSIX 系统会设为 0600；Windows 仅能设置只读位，请依赖用户目录 ACL`,
                `默认层数：日常 ${cfg.dailyEncryptionLayers} 层 / 生产 ${cfg.productionEncryptionLayers} 层`,
                '请把 key 文件与 memory.sqlite 一起备份；丢失 key 将无法解密已加密记忆。',
              ].join('\n'),
            }
          }
          default:
            return { kind: 'error', text: `未知子命令：${sub}\n\n${USAGE}` }
        }
      } catch (error) {
        return { kind: 'error', text: `/memory 执行失败：${error instanceof Error ? error.message : String(error)}` }
      }
    },
  })
}
