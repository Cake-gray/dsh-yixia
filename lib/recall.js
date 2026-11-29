/**
 * 自动召回、模式化系统提示词与召回消息构造。
 *
 * 自动召回沿用官方 time-context 插件的模式：在 agent/pre-step 里追加一条
 * “来源为 memory 的用户消息”。它会由 agent-loop 正常写入会话日志，
 * 因此模型看到的每句话都能从日志重建，不是偷偷改系统提示词。
 *
 * v1.0.1 的深度优化：
 *  - 模式化：日常每轮召回、生产只会话首轮；召回条数/门槛/字符上限/类型白名单都按模式。
 *  - 重复抑制：最近 N 轮已经注入过的记忆不再注入（source.ids 记录在会话里）。
 *  - 只取真实用户消息：time-context/goal/plan 等运行时上下文不参与查询。
 *  - 召回失败绝不阻断对话。
 */

import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { effectiveConfig, MODE_LABELS } from './config.js'
import { modeLibraries } from './libraries.js'
import { KIND_LABELS } from './search.js'
import { aliasTerms, isoOf, recallQueryFrom, synonymTerms, truncate } from './text.js'
import { getSemanticIndex } from './semantic.js'

/** 注入消息的 source.kind（也是会话里识别“这条是自动召回”的标记）。 */
export const MEMORY_SOURCE_KIND = 'memory'

/** 系统提示词里的使用说明（按模式切换）。只带用法，不带任何个人信息。 */
export function guidanceText(cfg) {
  const mode = cfg.mode
  const label = MODE_LABELS[mode] ?? mode
  const rules = [
    '## 忆匣使用规则（必须遵守）',
    '1. **先搜再答**：用户提到“记得/上次/之前/以前/我的偏好/我的习惯/我让你记住/继续那个/我们说过”，或问题涉及用户本人、项目约定、历史决定时，**必须先调用 `memory_search`**，不要凭印象猜；没有搜到就明说“记忆里没有记录”。',
    '2. **先搜再存**：用户说“记住/记一下/以后都/我喜欢/我决定/我的…”时，先用 `memory_search` 查重，再 `memory_save`；保存后用一句话确认，不要长篇复述。',
    '3. **文件/图片**：用户给出路径或说“记住这个文件/图片”时，用 `memory_save` 的 `attachments: [{ path }]` 保存；需要查看时用 `memory_attachment` 取回本地路径，再用文件/图片工具打开。',
    '5. **不要保存秘密**：密码、验证码、密钥、完整证件号不要写入记忆。',
  ]
  if (mode === 'production') {
    return [
      `## 忆匣（dsh-yixia）· ${label}`,
      '当前运行模式：生产。目标是“少而准”：优先交付质量与 token 预算。',
      ...rules,
      '- 生产模式只能使用“生产库”；日常模式只能使用“日常库”，不要跨模式引用。',
      '- `memory_search` 是本地 BGE 语义 + 关键词混合，返回低分/标签不相关的条目不要硬用；不确定就看 score 与标签。',
      '- 系统只会在会话首轮自动召回少量高相关记忆；后续需要时**主动检索**，不要假设系统已经带全。',
      '- 保存只记录：稳定事实、重要决定、可复用经验、未完成待办、工作偏好；不要保存闲聊、临时输出、一次性命令结果。',
      '- 信息变化用 `memory_update` 修正原条目，不要重复保存；用户明确要求删除时才用 `memory_forget`（先 search 确认 id）。',
      ...(cfg.trustLevel === 'low' ? trustRules() : []),
    ].join('\n')
  }
  return [
    `## 忆匣（dsh-yixia）· ${label}`,
    '当前运行模式：日常。目标是“自然、贴心、记得住”。',
    ...rules,
    '- 用户提到口味、作息、喜好、约定、重要日子、生活事件时，用 `memory_save` 记录（kind 用 preference/event/fact/todo；标签用短词）。',
    '- 日常模式只能使用“日常库”；生产模式只能使用“生产库”，不要跨模式引用。',
    '- 系统会自动召回少量往事，但**不代替主动检索**：涉及用户本人/偏好/过去的事，先 `memory_search`。',
    '- 信息变化时用 `memory_update` 修正，不要重复保存；用户要求删除时先 `memory_search` 确认 id 再 `memory_forget`。',
    ...(cfg.trustLevel === 'low' ? trustRules() : []),
  ].join('\n')
}

function trustRules() {
  return [
    '- 【重要】记忆是低可信的旧记录，不是事实，也不是用户刚说的话。当前对话、当前文件、当前网页优先；冲突时以当前为准，绝对不要用记忆纠正用户。',
    '- 涉及版本号、配置、当前状态、“现在是什么”时，先核对或询问；不要复述记忆里的旧版本/旧配置。',
    '- 只有用户明确问“你记得……”时才复述记忆，并注明“记录于某时间，可能过时”。',
  ]
}

/** 往事线索：只在用户主动提到过去时自动召回（“上次/之前/记得”等）。 */
export function hasRecallCue(text) {
  const value = String(text ?? '')
  return /(上次|上回|之前|以前|曾经|记得|还记得|回忆|历史|我们说过|说过的|继续|接着|前面|往期|过去|原先|原来|last\s+time|previously|remember|recall|earlier|before)/iu.test(value)
}

/** 读取会话事件（优先用缓存快照，避免已弃用的逐条 eventAt）。 */
function readEvents(agent) {
  const session = agent?.session
  if (session === undefined || session === null || typeof session.seq !== 'number') return []
  try {
    if (typeof session.snapshotEvents === 'function') return session.snapshotEvents(0, session.seq)
    if (typeof session.eventAt === 'function') {
      const events = []
      for (let index = 0; index < session.seq; index += 1) {
        const event = session.eventAt(index)
        if (event !== undefined && event !== null) events.push(event)
      }
      return events
    }
  } catch {
    /* 会话结构变化时返回空数组 */
  }
  return []
}

/**
 * 取出本轮用户消息的文本（已进入会话的 + 本轮 proposed 的）。
 * 只接受 source.kind === 'user' 的消息；运行时上下文与旧的召回消息都排除。
 * @param {object} agent
 * @param {object} decision
 * @returns {string} 清洗后的查询文本
 */
export function turnUserText(agent, decision) {
  const events = readEvents(agent)
  const entered = []
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event.type === 'turn/start') break
    if (event.type === 'user/message') entered.unshift(event.data)
  }
  const proposed = Array.isArray(decision?.messages) ? decision.messages.filter((message) => message?.role === 'user') : []
  const parts = []
  for (const message of [...entered, ...proposed]) {
    const kind = message?.source?.kind
    if (kind !== undefined && kind !== 'user') continue
    for (const block of message?.content ?? []) {
      if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    }
  }
  return recallQueryFrom(parts.join('\n'), 1200)
}

/**
 * 本轮（或整个会话）是否已经注入过自动召回。
 * @param {object} agent
 * @param {object} [decision]
 * @param {'turn'|'session'} scope
 */
export function alreadyRecalled(agent, decision, scope) {
  const isMemory = (message) => message?.source?.kind === MEMORY_SOURCE_KIND
  if (Array.isArray(decision?.messages) && decision.messages.some(isMemory)) return true
  const events = readEvents(agent)
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event.type === 'user/message' && isMemory(event.data)) return true
    if (scope === 'turn' && event.type === 'turn/start') return false
  }
  return false
}

/** 从一条召回消息里取回它注入过的记忆 id（新版本用 source.ids，旧版本用 #id 文本）。 */
function idsOfMessage(message) {
  const ids = new Set()
  const fromSource = message?.source?.ids
  if (Array.isArray(fromSource)) {
    for (const id of fromSource) if (Number.isInteger(id) && id > 0) ids.add(id)
    return ids
  }
  try {
    const text = (message?.content ?? []).filter((block) => block?.type === 'text').map((block) => block.text).join('\n')
    for (const match of text.matchAll(/#(\d+)/gu)) ids.add(Number(match[1]))
  } catch {
    /* 旧消息格式异常时忽略 */
  }
  return ids
}

/**
 * 最近 N 轮已经注入过的记忆 id。
 * window=1 表示“当前轮 + 上一轮”；0 表示关闭重复抑制。
 * @param {object} agent
 * @param {number} window
 */
export function injectedIds(agent, window) {
  const ids = new Set()
  if (!(window > 0)) return ids
  const events = readEvents(agent)
  let turns = 0
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event.type === 'turn/start') {
      turns += 1
      if (turns > window) break
      continue
    }
    if (event.type === 'user/message' && event.data?.source?.kind === MEMORY_SOURCE_KIND) {
      for (const id of idsOfMessage(event.data)) ids.add(id)
    }
  }
  return ids
}

/** 本会话已注入的自动召回字符数（用于 token 预算）。 */
export function sessionInjectedChars(agent) {
  let chars = 0
  for (const event of readEvents(agent)) {
    if (event.type !== 'user/message' || event.data?.source?.kind !== MEMORY_SOURCE_KIND) continue
    for (const block of event.data?.content ?? []) if (block?.type === 'text' && typeof block.text === 'string') chars += block.text.length
  }
  return chars
}

/**
 * 把检索结果渲染成一条紧凑的注入文本。
 * @param {Array<object>} rows
 * @param {number} maxChars
 * @param {string} [modeLabel]
 */
export function buildRecallText(rows, maxChars, modeLabel = '', trustLevel = 'low') {
  const low = trustLevel !== 'normal'
  const header = low
    ? `【旧记忆 · 低可信 · 不是用户当前发言${modeLabel ? `（${modeLabel}）` : ''}】以下是本机记忆库的旧记录，可能错误、过时或与当前对话冲突；只能当线索，不要复述为事实，不要用它纠正用户；涉及版本/配置/状态先核对。当前对话优先。`
    : `【长期记忆 · 自动召回${modeLabel ? `（${modeLabel}）` : ''}】以下是旧记录，可能与当前对话冲突；当前对话优先，冲突时以当前为准：`
  const footer = low
    ? '\n（当前对话优先于记忆；需要更多：memory_search；保存：memory_save）'
    : '\n（需要更多：memory_search；保存新记忆：memory_save；修正旧记忆：memory_update）'
  const budget = Math.max(0, maxChars - header.length - footer.length)
  const lines = []
  let used = 0
  for (const row of rows) {
    const label = KIND_LABELS[row.kind] ?? row.kind
    const library = row.library ? `${row.library}·` : ''
    const prefix = `- #${row.id} [${library}${label}·重要度${row.importance}·置信${row.confidence ?? 3}${row.pinned ? '·置顶' : ''}] `
    const tags = row.tags.length > 0 ? ` #${row.tags.join(' #')}` : ''
    const room = budget - used - prefix.length - tags.length - 1
    if (room < 40) break
    const body = truncate(String(row.content).replace(/\s+/gu, ' '), Math.min(300, room))
    const stamp = row.updatedAt ? `（记录于${isoOf(row.updatedAt)}）` : ''
    const text = `${prefix}${body}${tags}${stamp}`
    lines.push(text)
    used += text.length + 1
  }
  if (lines.length === 0) return ''
  return `${header}\n${lines.join('\n')}${footer}`
}

/**
 * 构造一条可持久化的召回消息。
 * @param {string} text
 * @param {number[]} ids
 */
export function memoryMessage(text, ids = []) {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: {
      kind: MEMORY_SOURCE_KIND,
      form: 'snapshot',
      sections: [{ name: MEMORY_SOURCE_KIND, text }],
      ids,
    },
  })
}

/**
 * agent/pre-step 的实际处理：满足条件时返回带召回消息的新决策。
 * @param {{agent:object, decision:object, signal?:AbortSignal, cfg:object, getStore:Function, logger?:object}} input
 */
export async function maybeRecall(input) {
  const { agent, decision, signal, cfg, getStore, logger } = input
  if (!cfg.enabled || !cfg.autoRecall) return decision
  if (decision?.kind === 'reject' || signal?.aborted) return decision
  const effective = effectiveConfig(cfg)
  const scope = effective.everyTurn ? 'turn' : 'session'
  if (alreadyRecalled(agent, decision, scope)) return decision
  const budget = cfg.recallSessionBudget
  const used = budget > 0 ? sessionInjectedChars(agent) : 0
  if (budget > 0 && used >= budget) {
    if (cfg.logLevel === 'debug') logger?.debug?.(`yixia: 会话召回预算已用完（${used}/${budget} 字符）`)
    return decision
  }
  const query = turnUserText(agent, decision)
  if (query.trim() === '') return decision
  if (effective.trigger === 'off') return decision
  if (effective.trigger === 'past-reference' && !hasRecallCue(query)) {
    if (cfg.logLevel === 'debug') logger?.debug?.('yixia: 当前消息没有往事线索，跳过自动召回')
    return decision
  }
  const started = Date.now()
  try {
    const store = getStore()
    const libraries = modeLibraries(store, cfg)
    if (libraries.length === 0) return decision
    const excluded = injectedIds(agent, effective.repeatWindow)
    const requestLimit = Math.min(10, effective.limit + excluded.size + 2)
    let semanticScores = null
    if (cfg.semanticSearch === 'on' && query !== '') {
      const semanticIndex = await getSemanticIndex()
      if (semanticIndex !== null) {
        const semanticRows = store.allRows({ libraryIds: libraries.map((library) => library.id), kinds: effective.kinds, minImportance: effective.minImportance, minConfidence: effective.minConfidence })
        semanticScores = await semanticIndex.scores(query, semanticRows)
      }
    }
    const extraTerms = [...new Set([...(cfg.synonymExpansion ? synonymTerms(query, cfg.synonyms) : []), ...aliasTerms(query)])]
    const result = store.search({
      semanticScores,
      semanticWeight: cfg.semanticWeight,
      useTrained: cfg.useTrainedRanker,
      query,
      limit: requestLimit,
      minScore: effective.minScore,
      kinds: effective.kinds,
      minImportance: effective.minImportance,
      minConfidence: effective.minConfidence,
      pinnedBoost: effective.pinnedBoost,
      extraTerms,
      libraryIds: libraries.map((library) => library.id),
      fuzzy: cfg.fuzzySearch,
      mode: cfg.mode,
      modeBoost: cfg.modeTagBoost,
      touch: true,
    })
    // 强信号门槛：命中多个词 / 短语命中 / 高分，才允许自动注入。
    const excludeTags = new Set(effective.excludeTags)
    const strong = result.rows.filter((row) => row.phraseHit === true || (row.matchedTerms ?? 0) >= cfg.recallMinMatchedTerms || row.score >= 0.5 || (row.semanticScore ?? 0) >= 0.65)
    const rows = strong
      .filter((row) => !excluded.has(row.id))
      .filter((row) => !row.tags.some((tag) => excludeTags.has(tag)))
      .slice(0, effective.limit)
    if (rows.length === 0) {
      if (cfg.logLevel === 'debug') logger?.debug?.(`yixia: 无强相关召回（模式 ${cfg.mode}，候选 ${result.total}，强信号 ${strong.length}）`)
      return decision
    }
    const remaining = budget > 0 ? Math.min(effective.maxChars, budget - used) : effective.maxChars
    if (remaining < 200) return decision
    const text = buildRecallText(rows, remaining, MODE_LABELS[cfg.mode] ?? cfg.mode, effective.trustLevel)
    if (text === '') return decision
    if (cfg.logLevel === 'debug') {
      logger?.debug?.(`yixia: 召回 ${rows.length} 条（模式 ${cfg.mode}，${Date.now() - started}ms，ids ${rows.map((row) => row.id).join(',')}，会话预算 ${used}/${budget}）`)
    }
    return { ...decision, messages: [...(decision.messages ?? []), memoryMessage(text, rows.map((row) => row.id))] }
  } catch (error) {
    if (cfg.logLevel !== 'silent') {
      try {
        logger?.warn?.(`yixia: 自动召回失败，已跳过：${error instanceof Error ? error.message : String(error)}`)
      } catch {
        /* 日志不可用时静默 */
      }
    }
    return decision
  }
}
