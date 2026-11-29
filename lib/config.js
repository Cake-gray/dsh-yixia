/**
 * 插件配置（Schemastery Schema）与运行模式。
 *
 * v1.0.1 起把“怎么记、怎么想”收敛成两个模式：
 *   - daily（日常）：生活助手。每轮自动召回、门槛低、条数多，鼓励主动记录偏好与事件。
 *   - production（生产）：写代码/交付。只在会话首轮自动召回、门槛高、条数少，
 *     只召回事实/偏好/决定/经验/待办，保存默认重要度更高。
 *
 * 所有字段仍可单独覆盖：0 / -1 / 空数组表示“跟随模式”，其余值手动覆盖。
 * 所有字段都标了 .volatile()：在 DSH 插件设置页保存后热更新到运行中的实例，
 * 不需要重启、不会重建数据库连接。
 *
 * 兼容性：v1.0.0 的字段名与类型全部保留（recallEveryTurn 仍是布尔；
 * recallLimit/recallMinScore/recallMaxChars 的默认值改为 0/-1/0 表示“跟随模式”，
 * 老配置里显式写过的数值仍然作为手动覆盖生效）。
 */

import z from '@deepseek-ai/schemastery'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { KINDS } from './search.js'

/** 记忆库默认文件名。 */
export const DEFAULT_DB_NAME = 'memory.sqlite'

/** 两种运行模式。 */
export const MODES = ['daily', 'production']

/** 模式的中文展示名。 */
export const MODE_LABELS = {
  daily: '日常模式',
  production: '生产模式',
}

/** 模式的推荐参数（用户没有手动覆盖时生效）。 */
export const MODE_PROFILES = {
  daily: {
    everyTurn: true,
    limit: 6,
    minScore: 0.4,
    maxChars: 1600,
    kinds: [...KINDS],
    minImportance: 1,
    saveImportance: 3,
    recallTrigger: 'past-reference',
  },
  production: {
    everyTurn: false,
    limit: 3,
    minScore: 0.4,
    maxChars: 900,
    kinds: ['fact', 'preference', 'decision', 'lesson', 'todo'],
    minImportance: 2,
    saveImportance: 4,
    recallTrigger: 'off',
  },
}

/**
 * 解析 DSH 主目录：优先 $DSH_HOME，其次从 profileContext.dir 反推，
 * 最后退回 ~/.dsh（与 DSH 自身的 resolveDshHome 规则一致）。
 * @param {object} [ctx] Cordis 上下文
 * @returns {string} 绝对路径
 */
export function resolveDshHome(ctx) {
  const env = process.env.DSH_HOME
  if (typeof env === 'string' && env.trim() !== '') return resolve(env)
  const profileDir = ctx?.get?.('profileContext')?.dir
  if (typeof profileDir === 'string' && profileDir.trim() !== '') return dirname(dirname(resolve(profileDir)))
  return join(homedir(), '.dsh')
}

/** 展开 `~` 与相对路径。 */
export function expandPath(input, home) {
  const raw = String(input ?? '').trim()
  if (raw === '') return ''
  let path = raw
  if (path === '~') path = homedir()
  else if (path.startsWith('~/') || path.startsWith('~\\')) path = join(homedir(), path.slice(2))
  path = path.replace(/^%USERPROFILE%/iu, homedir()).replace(/^\$HOME/u, homedir())
  if (!isAbsolute(path)) path = join(home, path)
  return resolve(path)
}

const DEFAULT_SYNONYMS = { '火锅': ['麻辣', '聚餐'], '咖啡': ['拿铁', '美式'], '电脑': ['pc', '笔记本'], '手机': ['电话', '移动'], '视频': ['影片', '短片'], '工作': ['上班', '项目'], '学习': ['读书', '课程'], '家': ['家里', '住处'] }

export const Config = z.object({
  mode: z.union(MODES).default('daily').volatile().description('运行模式。daily=日常：每轮召回、门槛低、鼓励记录生活偏好；production=生产：只会话首轮召回、门槛高、只召回与工作相关的类型、保存默认重要度更高。切换立即生效。'),

  enabled: z.boolean().default(true).volatile().description('总开关。关闭后工具拒绝执行、不自动召回、系统提示词说明也不注入；已有记忆仍保留。'),
  storePath: z.string().default('').volatile().description('记忆库文件路径。留空 = <DSH_HOME>/memory/memory.sqlite；可填绝对路径或 ~/ 开头。修改后自动切换（旧库不删）。'),

  autoRecall: z.boolean().default(true).volatile().description('自动召回总开关。关闭后只能靠模型主动 memory_search。'),
  recallEveryTurn: z.boolean().default(true).volatile().description('自动召回频率。true=跟随模式（日常每轮、生产仅会话首轮）；false=两种模式都只在会话首轮召回。'),
  recallLimit: z.natural().min(0).max(10).default(0).volatile().description('每轮最多召回几条。0=按模式（日常 6 / 生产 3）；1-10 手动覆盖。'),
  recallMinScore: z.number().min(-1).max(1).default(-1).volatile().description('召回相关度门槛（0-1）。-1=按模式（日常 0.14 / 生产 0.30）；0-1 手动覆盖。越高越严格。'),
  recallMaxChars: z.natural().min(0).max(8000).default(0).volatile().description('单次召回注入的字符上限。0=按模式（日常 1600 / 生产 900）；200-8000 手动覆盖。'),
  includeKinds: z.array(z.union(KINDS)).default([]).volatile().description('自动召回的类型白名单。留空=按模式（日常全部；生产不含“事件”）。非空时两种模式都用它。'),
  minImportance: z.natural().min(0).max(5).default(0).volatile().description('自动召回的最低重要度。0=按模式（日常 1 全收 / 生产 2 起）；1-5 手动覆盖。'),
  recallRepeatWindow: z.natural().min(0).max(10).default(1).volatile().description('重复召回抑制：最近 N 轮已经注入过的记忆不再重复注入（0=关闭）。默认 1，避免连续两轮刷同一条。'),
  recallSessionBudget: z.natural().min(0).max(50000).default(6000).volatile().description('每个会话自动召回的总字符预算（0=不限制）。累计注入超过预算后不再自动召回，用于稳定 token 消耗。'),
  recallMinMatchedTerms: z.natural().min(1).max(6).default(2).volatile().description('自动召回的强信号门槛：至少命中几个查询词才注入（短语命中或高分可豁免）。默认 2，减少不相关召回。'),
  recallTrigger: z.union(['auto', 'off', 'past-reference', 'always']).default('auto').volatile().description('自动召回触发条件。auto=按模式（日常仅在提到“上次/之前/记得”等往事线索时召回；生产模式默认关闭自动召回）；off=从不自动召回；past-reference=只在往事线索时；always=每轮都尝试（不推荐）。'),
  recallExcludeTags: z.array(z.string()).default(['版本', 'version', '发布', 'release', '状态', 'status']).volatile().description('自动召回排除这些标签的记忆（手动 memory_search 仍可搜到）。默认排除版本/发布/状态类易过时信息，避免与当前对话混淆。'),
  trustLevel: z.union(['low', 'normal']).default('low').volatile().description('记忆可信级别。low=记忆只是“可能过时的线索”，不得当作事实、不得用来纠正用户，涉及版本/配置/状态必须先核对；normal=常规提示。默认 low。'),
  recallMinConfidence: z.natural().min(1).max(5).default(2).volatile().description('自动召回的最低置信度（1-5）。记忆保存时可用 confidence 标注可信度，默认 3；低于该值不自动召回。'),
  pinnedBoost: z.number().min(0).max(1).default(0.3).volatile().description('置顶记忆的排序加成（0-1）。置顶只影响排序与裁剪保护，不会绕过低可信提示。'),
  synonymExpansion: z.boolean().default(true).volatile().description('查询同义词扩展：把“火锅/麻辣、电脑/PC”等近义词一起参与检索，缓解没有语义搜索的问题。'),
  synonyms: z.dict(z.array(z.string())).default(DEFAULT_SYNONYMS).volatile().description('同义词表（JSON 对象：词 → 近义词数组）。可自行增删；仅影响关键词扩展。'),
  modeTagBoost: z.number().min(0).max(1).default(0.2).volatile().description('模式匹配加成：记忆的 mode 与当前模式一致时，得分提高该比例（0-1）。'),
  autoTagMode: z.boolean().default(true).volatile().description('保存时自动加 `mode:<当前模式>` 标签，便于按模式加权、筛选与导出。'),

  guidance: z.boolean().default(true).volatile().description('在系统提示词中加入当前模式的“长期记忆”使用说明。'),
  defaultKind: z.union(KINDS).default('fact').volatile().description('memory_save 未指定类型时的默认类型。'),
  saveImportance: z.natural().min(0).max(5).default(0).volatile().description('保存时默认重要度。0=按模式（日常 3 / 生产 4）；1-5 手动覆盖。'),

  dedupe: z.boolean().default(true).volatile().description('保存时去重：先按归一化正文完全相同去重，再按近似相似度合并。'),
  similarityThreshold: z.number().min(0).max(1).default(0.9).volatile().description('近似去重阈值（字符三元组 Jaccard）。0=只做完全相同去重；推荐 0.85-0.95。'),
  maxMemories: z.natural().min(100).max(100000).default(5000).volatile().description('记忆条数上限。超出后自动淘汰（默认 5000）。'),
  pruneProtectImportance: z.natural().min(1).max(5).default(4).volatile().description('裁剪保护：重要度 >= 该值的记忆最后才删除（1-5）。'),

  maxContentChars: z.natural().min(200).max(20000).default(4000).volatile().description('单条记忆正文最大字符数（保存与更新都受约束）。'),
  searchMinScore: z.number().min(0).max(1).default(0.4).volatile().description('memory_search 默认相关度门槛。0.4 用于挡掉大量弱相关结果；可手动覆盖。'),
  maxAttachmentsPerMemory: z.natural().min(1).max(20).default(5).volatile().description('单条记忆最多附件数（文件/图片）。默认 5。'),
  maxAttachmentBytes: z.natural().min(1024).max(50_000_000).default(10_000_000).volatile().description('单个附件最大字节数（默认 10MB）。附件正文加密后存 SQLite。'),
  useTrainedRanker: z.boolean().default(false).volatile().description('检索排序是否使用训练出来的权重（lib/ranker-weights.json）。默认 false=用手写经验权重。在合成数据上训练权重只带来 +0.0016 MRR（5 轮均值，2 胜 1 负 2 平），属于噪声范围，所以默认不开；想自己试可在设置页打开。没有模型文件时无论开关都会回落到手写权重。'),
  semanticSearch: z.union(['on', 'off']).default('on').volatile().description('词向量语义检索：用 49.15M 参数的 CBOW 词向量做全库向量扫描（不是大模型，不保证零词交集）。模型缺失/损坏时自动回落到关键词。'),
  semanticWeight: z.number().min(0.1).max(0.9).default(0.65).volatile().description('语义分在混合打分中的权重：0.5=关键词与语义各一半；模型弱时建议 0.3。'),

  sensitiveGuard: z.union(['block', 'warn', 'off']).default('block').volatile().description('写入前的敏感信息检查。block=命中密码/密钥/验证码/证件号等高风险内容时拒绝保存（默认）；warn=照样保存但在结果里提示；off=不检查。它是模式匹配，会漏也会误杀，用途是防手滑，不是安全边界。'),
  searchDefaultLimit: z.natural().min(1).max(50).default(8).volatile().description('memory_search 未指定 limit 时返回的条数。'),
  exportDir: z.string().default('').volatile().description('导出目录。留空 = <DSH_HOME>/memory/exports；memory_export 与 /memory export 都写到这里。'),
  enableCommands: z.boolean().default(true).volatile().description('注册 /memory 人工命令（stats/list/search/forget/export/mode）。关闭后仍可用工具。'),
  fuzzySearch: z.boolean().default(true).volatile().description('模糊检索：开启时用中文二元词/英文单词 + IDF 打分；关闭时只匹配完整查询子串（更快、更严格）。'),
  logLevel: z.union(['silent', 'warn', 'debug']).default('warn').volatile().description('日志级别：silent=不记警告；warn=记录召回/数据库错误；debug=额外记录召回命中与耗时。'),

  dailyLibraryLimit: z.natural().min(0).max(1000).default(50).volatile().description('日常库数量上限。默认 50；0=不限制（最多 1000）。'),
  productionLibraryLimit: z.natural().min(0).max(1000).default(50).volatile().description('生产库数量上限。默认 50；0=不限制（最多 1000）。'),
  allowedLibraries: z.array(z.string()).default([]).volatile().description('AI 可以访问的库名列表。留空=所有开启“AI 可用”的库；非空=只允许这些库（仍要求库本身 AI 可用）。'),
  defaultDailyLibrary: z.string().default('日常').volatile().description('日常模式下 memory_save 默认写入的库名；库不存在时用该模式的第一个库。'),
  defaultProductionLibrary: z.string().default('生产').volatile().description('生产模式下 memory_save 默认写入的库名；库不存在时用该模式的第一个库。'),
  encryptionEnabled: z.boolean().default(true).volatile().description('是否加密新写入的正文。关闭后新记忆明文保存；已加密的旧数据仍用 key 文件解密。'),
  keyPath: z.string().default('').volatile().description('加密主密钥文件路径。留空 = <DSH_HOME>/memory/memory.key。换机时请把 DB 与该文件一起搬走。'),
  dailyEncryptionLayers: z.natural().min(1).max(4).default(2).volatile().description('日常库默认加密层数（1-4，默认 2，追求快速）。单个库可在 memory_library 里覆盖。'),
  productionEncryptionLayers: z.natural().min(6).max(16).default(10).volatile().description('生产库默认加密层数（6-16，默认 10，追求强度）。单个库可在 memory_library 里覆盖。'),
  autoEncryptLegacy: z.boolean().default(true).volatile().description('打开数据库时自动把明文旧数据加密（可能较慢，首次升级建议手动 /memory encrypt）。'),
  autoBackupBeforeMigration: z.boolean().default(true).volatile().description('数据库结构升级前自动用 VACUUM INTO 做一致性备份（推荐开启）。'),
  checkIntegrityOnOpen: z.boolean().default(false).volatile().description('打开数据库时做 quick_check（更稳但稍慢；可用 /memory check 手动检查）。'),
  backupDir: z.string().default('').volatile().description('备份目录。留空 = <DSH_HOME>/memory/backups；/memory backup 与迁移前备份使用。'),
})

/**
 * 读取“此刻的值”：volatile 字段是 { get() } 引用，普通字段是值本身。
 * @param {unknown} field
 */
function val(field) {
  return field !== null && typeof field === 'object' && typeof field.get === 'function' ? field.get() : field
}

function clampInt(value, min, max, fallback) {
  const n = Math.round(Number(value))
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback
}

function clampNumber(value, min, max, fallback) {
  const n = Number(value)
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback
}

/**
 * 生成一个按需读取最新配置的视图。
 * @param {object} config apply() 收到的原始 Config
 * @param {{dshHome?:string}} [options]
 */
export function liveConfig(config, options = {}) {
  const home = options.dshHome ?? resolveDshHome()
  const storePath = () => {
    const expanded = expandPath(val(config.storePath), home)
    return expanded !== '' ? expanded : join(home, 'memory', DEFAULT_DB_NAME)
  }
  const exportDir = () => {
    const expanded = expandPath(val(config.exportDir), home)
    return expanded !== '' ? expanded : join(home, 'memory', 'exports')
  }
  const mode = () => {
    const raw = val(config.mode)
    return MODES.includes(raw) ? raw : 'daily'
  }
  const includeKinds = () => {
    const raw = val(config.includeKinds)
    if (!Array.isArray(raw)) return []
    return [...new Set(raw.filter((kind) => KINDS.includes(kind)))]
  }
  return {
    home,
    get mode() { return mode() },
    get modeLabel() { return MODE_LABELS[mode()] ?? mode() },
    get enabled() { return val(config.enabled) !== false },
    get storePath() { return storePath() },
    get autoRecall() { return val(config.autoRecall) !== false },
    get recallEveryTurn() { return val(config.recallEveryTurn) !== false },
    get recallLimit() { return clampInt(val(config.recallLimit), 0, 10, 0) },
    get recallMinScore() { return clampNumber(val(config.recallMinScore), -1, 1, -1) },
    get recallMaxChars() { return clampInt(val(config.recallMaxChars), 0, 8000, 0) },
    get includeKinds() { return includeKinds() },
    get minImportance() { return clampInt(val(config.minImportance), 0, 5, 0) },
    get recallRepeatWindow() { return clampInt(val(config.recallRepeatWindow), 0, 10, 1) },
    get recallSessionBudget() { return clampInt(val(config.recallSessionBudget), 0, 50000, 6000) },
    get recallMinMatchedTerms() { return clampInt(val(config.recallMinMatchedTerms), 1, 6, 2) },
    get recallTrigger() { const value = val(config.recallTrigger); return ['auto', 'off', 'past-reference', 'always'].includes(value) ? value : 'auto' },
    get recallExcludeTags() { const raw = val(config.recallExcludeTags); if (!Array.isArray(raw)) return ['版本', 'version', '发布', 'release', '状态', 'status']; return raw.map((tag) => String(tag).trim().toLowerCase()).filter(Boolean) },
    get trustLevel() { return val(config.trustLevel) === 'normal' ? 'normal' : 'low' },
    get recallMinConfidence() { return clampInt(val(config.recallMinConfidence), 1, 5, 2) },
    get pinnedBoost() { return clampNumber(val(config.pinnedBoost), 0, 1, 0.3) },
    get synonymExpansion() { return val(config.synonymExpansion) !== false },
    get synonyms() { const raw = val(config.synonyms) ?? DEFAULT_SYNONYMS; const out = {}; if (raw && typeof raw === 'object') for (const [key, list] of Object.entries(raw)) { if (!Array.isArray(list)) continue; const clean = list.map((item) => String(item).trim()).filter(Boolean); if (clean.length) out[String(key).trim().toLowerCase()] = clean } return out },
    get modeTagBoost() { return clampNumber(val(config.modeTagBoost), 0, 1, 0.2) },
    get autoTagMode() { return val(config.autoTagMode) !== false },
    get guidance() { return val(config.guidance) !== false },
    get defaultKind() { const kind = val(config.defaultKind); return KINDS.includes(kind) ? kind : 'fact' },
    get saveImportance() { return clampInt(val(config.saveImportance), 0, 5, 0) },
    get dedupe() { return val(config.dedupe) !== false },
    get similarityThreshold() { return clampNumber(val(config.similarityThreshold), 0, 1, 0.9) },
    get maxMemories() { return clampInt(val(config.maxMemories), 100, 100000, 5000) },
    get pruneProtectImportance() { return clampInt(val(config.pruneProtectImportance), 1, 5, 4) },
    get maxContentChars() { return clampInt(val(config.maxContentChars), 200, 20000, 4000) },
    get searchMinScore() { return clampNumber(val(config.searchMinScore), 0, 1, 0.4) },
    get maxAttachmentsPerMemory() { return clampInt(val(config.maxAttachmentsPerMemory), 1, 20, 5) },
    get maxAttachmentBytes() { return clampInt(val(config.maxAttachmentBytes), 1024, 50_000_000, 10_000_000) },
    get useTrainedRanker() { return val(config.useTrainedRanker) === true },
    get semanticSearch() { return val(config.semanticSearch) === 'on' ? 'on' : 'off' },
    get semanticWeight() { return clampNumber(val(config.semanticWeight), 0.1, 0.9, 0.5) },
    get sensitiveGuard() { const value = val(config.sensitiveGuard); return ['block', 'warn', 'off'].includes(value) ? value : 'block' },
    get searchDefaultLimit() { return clampInt(val(config.searchDefaultLimit), 1, 50, 8) },
    get exportDir() { return exportDir() },
    get enableCommands() { return val(config.enableCommands) !== false },
    get fuzzySearch() { return val(config.fuzzySearch) !== false },
    get logLevel() { const level = val(config.logLevel); return ['silent', 'warn', 'debug'].includes(level) ? level : 'warn' },
    get keyPath() { const expanded = expandPath(val(config.keyPath), home); return expanded !== '' ? expanded : join(home, 'memory', 'memory.key') },
    get dailyLibraryLimit() { return clampInt(val(config.dailyLibraryLimit), 0, 1000, 50) },
    get productionLibraryLimit() { return clampInt(val(config.productionLibraryLimit), 0, 1000, 50) },
    get libraryLimit() { return (mode) => (mode === 'production' ? this.productionLibraryLimit : this.dailyLibraryLimit) },
    get allowedLibraries() { const raw = val(config.allowedLibraries); return Array.isArray(raw) ? [...new Set(raw.map((name) => String(name).trim()).filter(Boolean))] : [] },
    get defaultDailyLibrary() { const name = String(val(config.defaultDailyLibrary) ?? '').trim(); return name === '' ? '日常' : name },
    get defaultProductionLibrary() { const name = String(val(config.defaultProductionLibrary) ?? '').trim(); return name === '' ? '生产' : name },
    get defaultNames() { return { daily: this.defaultDailyLibrary, production: this.defaultProductionLibrary } },
    get encryptionEnabled() { return val(config.encryptionEnabled) !== false },
    get dailyEncryptionLayers() { return clampInt(val(config.dailyEncryptionLayers), 1, 4, 2) },
    get productionEncryptionLayers() { return clampInt(val(config.productionEncryptionLayers), 6, 16, 10) },
    get layersFor() { return (mode, override) => { const value = Number(override) || 0; if (value >= 1 && value <= 16) return value; return mode === 'production' ? this.productionEncryptionLayers : this.dailyEncryptionLayers } },
    get autoEncryptLegacy() { return val(config.autoEncryptLegacy) === true },
    get autoBackupBeforeMigration() { return val(config.autoBackupBeforeMigration) !== false },
    get checkIntegrityOnOpen() { return val(config.checkIntegrityOnOpen) === true },
    get backupDirResolved() { const expanded = expandPath(val(config.backupDir), home); return expanded !== '' ? expanded : join(home, 'memory', 'backups') },
    get dbExists() { return existsSync(storePath()) },
  }
}

/**
 * 合并“模式推荐值”和“用户手动覆盖”，得到本轮实际生效的召回/保存参数。
 * @param {ReturnType<typeof liveConfig>} cfg
 */
export function effectiveConfig(cfg) {
  const profile = MODE_PROFILES[cfg.mode] ?? MODE_PROFILES.daily
  return {
    mode: cfg.mode,
    modeLabel: cfg.modeLabel,
    everyTurn: cfg.recallEveryTurn === false ? false : profile.everyTurn,
    limit: cfg.recallLimit > 0 ? clampInt(cfg.recallLimit, 1, 10, profile.limit) : profile.limit,
    minScore: cfg.recallMinScore >= 0 ? clampNumber(cfg.recallMinScore, 0, 1, profile.minScore) : profile.minScore,
    maxChars: cfg.recallMaxChars >= 200 ? clampInt(cfg.recallMaxChars, 200, 8000, profile.maxChars) : profile.maxChars,
    kinds: cfg.includeKinds.length > 0 ? cfg.includeKinds : profile.kinds,
    minImportance: cfg.minImportance > 0 ? cfg.minImportance : profile.minImportance,
    saveImportance: cfg.saveImportance > 0 ? cfg.saveImportance : profile.saveImportance,
    trigger: cfg.recallTrigger === 'auto' ? profile.recallTrigger ?? 'past-reference' : cfg.recallTrigger,
    excludeTags: cfg.recallExcludeTags,
    trustLevel: cfg.trustLevel,
    minConfidence: cfg.recallMinConfidence,
    pinnedBoost: cfg.pinnedBoost,
    repeatWindow: cfg.recallRepeatWindow,
    modeTagBoost: cfg.modeTagBoost,
    profile,
  }
}
