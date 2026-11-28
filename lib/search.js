/**
 * 记忆检索打分（纯函数，无 I/O）。
 *
 * 存储层把每条记忆预处理成：
 *   { id, contentNorm, tagNorm, mode, importance, updatedAt, hits, ... }
 * 本模块只负责把「查询」和「候选行」变成带 score 的排序结果。
 *
 * 为什么不用 FTS5：
 * - 内置 trigram 分词器对 2 个汉字的词（“火锅”“周五”）完全无法命中，而中文里 2 字词占大多数；
 * - 记忆条数上限默认 5000，缓存后的线性扫描在毫秒级，简单、可测试、无隐藏行为。
 */

import { normalizeText, queryTerms } from './text.js'
import { resolveWeights, scoreFeatures } from './ranker.js'

/** 允许的记忆类型。 */
export const KINDS = ['fact', 'preference', 'decision', 'lesson', 'todo', 'event']

/** 类型的中文标签（仅用于渲染，不参与存储）。 */
export const KIND_LABELS = {
  fact: '事实',
  preference: '偏好',
  decision: '决定',
  lesson: '经验',
  todo: '待办',
  event: '事件',
}

/** 打分权重：合计 1.0，方便把分数解释为 0~1 的相关度。 */
export const WEIGHTS = {
  coverage: 0.53,
  tag: 0.15,
  phrase: 0.1,
  freshness: 0.05,
  importance: 0.08,
  usage: 0.04,
  confidence: 0.05,
}

/**
 * 为一次查询构建特征上下文（词项、文档频率、IDF 权重）。
 * 单独抽出来，是为了让 tools/train-ranker.mjs 和线上检索用**同一份**特征计算：
 * 训练和线上只要有一处不一致，学出来的权重就是假的。
 *
 * @param {Array<object>} rows 候选行（需带 contentNorm / tagNorm）
 * @param {string} query
 * @param {{extraTerms?:string[]}} [options]
 */
export function buildContext(rows, query, options = {}) {
  const normQuery = normalizeText(query)
  if (normQuery === '' || !Array.isArray(rows) || rows.length === 0) return null
  const extras = Array.isArray(options.extraTerms) ? options.extraTerms : []
  const terms = [...new Set([...queryTerms(query), ...extras.map((term) => String(term).trim().toLowerCase()).filter(Boolean)])]
  const total = rows.length

  // 文档频率：一个词出现在多少条记忆里。出现越普遍，权重越低（IDF）。
  const df = new Map()
  for (const term of terms) df.set(term, 0)
  for (const row of rows) {
    const content = row.contentNorm ?? ''
    const tags = row.tagNorm ?? ''
    for (const term of terms) {
      if (content.includes(term) || tags.includes(term)) df.set(term, (df.get(term) ?? 0) + 1)
    }
  }

  // 只保留“语料里真正出现过”的词参与覆盖率分母。
  // 否则一句自然语言会带进十几个库里根本没有的词，把真正命中的词稀释成接近 0 分。
  const weighted = terms
    .map((term) => ({ term, docFreq: df.get(term) ?? 0 }))
    .filter((entry) => entry.docFreq > 0)
    .map((entry) => ({ term: entry.term, weight: Math.log(1 + total / (1 + entry.docFreq)) }))
  const rareLimit = Math.max(1, Math.ceil(total * 0.05))
  const totalWeight = weighted.reduce((sum, entry) => sum + entry.weight, 0)
  if (totalWeight <= 0) return null
  return { normQuery, terms, df, weighted, rareLimit, totalWeight, total }
}

/**
 * 单行特征。hit=false 表示这行与查询没有任何词项交集，直接跳过。
 * @returns {{hit:false}|{hit:true,matched:number,rare:number,phraseHit:boolean,features:Record<string,number>}}
 */
export function featuresOfRow(ctx, row, now = Date.now()) {
  if (ctx === null) return { hit: false }
  const content = row.contentNorm ?? ''
  const tags = row.tagNorm ?? ''
  let contentWeight = 0
  let tagWeight = 0
  let matched = 0
  let rare = 0
  for (const entry of ctx.weighted) {
    const inContent = content.includes(entry.term)
    const inTags = tags.includes(entry.term)
    if (!inContent && !inTags) continue
    matched += 1
    if ((ctx.df.get(entry.term) ?? 0) <= ctx.rareLimit) rare += 1
    if (inContent) contentWeight += entry.weight
    if (inTags) tagWeight += entry.weight
  }
  const phrase = ctx.normQuery.length >= 2 && content.includes(ctx.normQuery)
  // 单字/整句兜底：没有命中任何词，但正文包含完整查询时，视为弱命中。
  if (matched === 0 && !phrase) return { hit: false }

  const ageDays = Math.max(0, (now - (row.updatedAt ?? now)) / 86_400_000)
  return {
    hit: true,
    matched,
    rare,
    phraseHit: phrase,
    features: {
      coverage: contentWeight / ctx.totalWeight,
      tag: tagWeight / ctx.totalWeight,
      phrase: phrase ? 1 : 0,
      freshness: Math.exp(-ageDays / 45),
      importance: Math.max(0, Math.min(1, ((row.importance ?? 3) - 1) / 4)),
      usage: Math.min(1, Math.log1p(Math.max(0, row.hits ?? 0)) / 3),
      confidence: Math.max(0, Math.min(1, ((row.confidence ?? 3) - 1) / 4)),
    },
  }
}

/**
 * 给候选记忆打分并排序（模糊检索）。
 *
 * score = Σ 权重 × 特征，权重来自 lib/ranker.js：
 * 默认是手写经验值；存在训练产物 ranker-weights.json 时用学出来的值。
 *
 * @param {Array<object>} rows 预处理过的候选行
 * @param {string} query 查询文本
 * @param {{now?:number,minScore?:number,mode?:string|null,modeBoost?:number,weights?:object,useTrained?:boolean}} [options]
 * @returns {Array<object>} 过滤并按分数降序排列的副本（附 score、matchedTerms）
 */
export function scoreRows(rows, query, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const minScore = Number.isFinite(options.minScore) ? options.minScore : 0
  const normQuery = normalizeText(query)
  if (normQuery === '' || !Array.isArray(rows) || rows.length === 0) return []

  const weights = options.weights ?? resolveWeights(options)
  if (options.fuzzy === false) return exactRows(rows, normQuery, now, minScore, options, weights)

  const ctx = buildContext(rows, query, options)
  const semantic = typeof options.semantic === 'function' ? options.semantic : null
  const semanticScores = options.semanticScores instanceof Map ? options.semanticScores : null
  if (ctx === null && semantic === null && semanticScores === null) return []
  const semanticWeight = Math.max(0, Math.min(1, Number.isFinite(options.semanticWeight) ? options.semanticWeight : 0.5))

  const results = []
  for (const row of rows) {
    const detail = featuresOfRow(ctx, row, now)
    const keywordScore = detail.hit ? scoreFeatures(weights, detail.features) : 0
    const semanticScore = semanticScores !== null ? Math.max(0, Math.min(1, Number(semanticScores.get(row.id)) || 0)) : (semantic === null ? 0 : Math.max(0, Math.min(1, Number(semantic(row)) || 0)))
    if (!detail.hit && semanticScore <= 0) continue
    const score = (semanticScores === null && semantic === null) ? keywordScore : (1 - semanticWeight) * keywordScore + semanticWeight * semanticScore
    if (score < minScore) continue
    results.push(withModeBoost({ ...row, score, semanticScore, matchedTerms: detail.hit ? detail.matched : 0, rareMatches: detail.hit ? detail.rare : 0, phraseHit: detail.hit ? detail.phraseHit : false }, options))
  }

  results.sort((a, b) => b.score - a.score || (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || b.id - a.id)
  return results
}

/** 精确子串模式：关闭 fuzzy 时使用，更快也更严格。 */
function exactRows(rows, normQuery, now, minScore, options, weights) {
  const results = []
  for (const row of rows) {
    const content = row.contentNorm ?? ''
    const tags = row.tagNorm ?? ''
    if (!content.includes(normQuery) && !tags.includes(normQuery)) continue
    const ageDays = Math.max(0, (now - (row.updatedAt ?? now)) / 86_400_000)
    const freshness = Math.exp(-ageDays / 45)
    const importance = Math.max(0, Math.min(1, ((row.importance ?? 3) - 1) / 4))
    const usage = Math.min(1, Math.log1p(Math.max(0, row.hits ?? 0)) / 3)
    const confidence = Math.max(0, Math.min(1, ((row.confidence ?? 3) - 1) / 4))
    const score = 0.5 + (weights.freshness * freshness + weights.importance * importance + weights.usage * usage + weights.confidence * confidence)
    if (score < minScore) continue
    results.push(withModeBoost({ ...row, score, matchedTerms: 1, rareMatches: 1, phraseHit: true }, options))
  }
  return results.sort((a, b) => b.score - a.score || (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || b.id - a.id)
}

/** 与当前模式相同的记忆获得一个温和加成（不会把无关记忆带进来，只调整排序）。 */
function withModeBoost(row, options) {
  let score = row.score
  const boost = Number.isFinite(options.modeBoost) ? Math.max(0, Math.min(1, options.modeBoost)) : 0
  if (boost > 0 && options.mode !== undefined && options.mode !== null && row.mode === options.mode) score *= 1 + boost
  const pinBoost = Number.isFinite(options.pinnedBoost) ? Math.max(0, Math.min(1, options.pinnedBoost)) : 0
  if (pinBoost > 0 && row.pinned === true) score *= 1 + pinBoost
  return score === row.score ? row : { ...row, score: Math.min(0.99, score) }
}

/**
 * 仅按更新时间排序（空查询 = 浏览最近记忆）。
 * @param {Array<object>} rows
 * @param {number} limit
 */
export function recentRows(rows, limit) {
  return [...rows]
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || b.id - a.id)
    .slice(0, Math.max(0, limit))
}
