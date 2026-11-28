/**
 * 排序模型：一个 7 维线性 scorer —— **不是语言模型**，别把它想大。
 *
 * 它做的事：把检索里已经在算的 7 个特征（命中覆盖率、标签覆盖率、短语命中、
 * 新鲜度、重要度、使用次数、置信度）乘上一组学出来的权重。
 *
 * 权重来源两种：
 *  - 手写默认值（DEFAULT_WEIGHTS）：就是 v0.1.0 的经验值；
 *  - 训练出来的值（ranker-weights.json，由 tools/train-ranker.mjs 生成）：
 *    同一份代码算特征，配对样本上做 pairwise logistic 训练。
 *
 * 模型文件不存在、格式或特征顺序不匹配时，自动回落到手写权重——
 * 不会因为一个坏 json 把检索弄挂。
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 特征顺序（顺序变了权重就不能复用，所以写进模型文件做校验）。 */
export const FEATURES = ['coverage', 'tag', 'phrase', 'freshness', 'importance', 'usage', 'confidence']

/** 手写默认权重（v0.1.0 的经验值，合计 1.0）。 */
export const DEFAULT_WEIGHTS = {
  coverage: 0.53,
  tag: 0.15,
  phrase: 0.1,
  freshness: 0.05,
  importance: 0.08,
  usage: 0.04,
  confidence: 0.05,
}

const HERE = dirname(fileURLToPath(import.meta.url))
/** 训练产物的默认位置（与 lib 同目录，随包发布）。 */
export const WEIGHTS_FILE = join(HERE, 'ranker-weights.json')

/** 把任意权重归一化成"非负 + 合计 1"，保持 score 落在 0~1，不破坏 minScore 阈值语义。 */
export function normalizeWeights(input) {
  const out = {}
  let sum = 0
  for (const key of FEATURES) {
    const value = Number(input?.[key])
    out[key] = Number.isFinite(value) && value > 0 ? value : 0
    sum += out[key]
  }
  if (sum <= 0) return { ...DEFAULT_WEIGHTS }
  for (const key of FEATURES) out[key] = out[key] / sum
  return out
}

/** 线性打分。features 里缺的键当 0。 */
export function scoreFeatures(weights, features) {
  let score = 0
  for (const key of FEATURES) score += (weights?.[key] ?? 0) * (features?.[key] ?? 0)
  return score
}

let cache

/** 读取训练权重；失败返回 null（调用方回落到手写权重）。 */
export function loadTrainedWeights(file = WEIGHTS_FILE) {
  if (cache !== undefined && file === WEIGHTS_FILE) return cache
  let loaded = null
  try {
    if (existsSync(file)) {
      const raw = JSON.parse(readFileSync(file, 'utf8'))
      const sameOrder = Array.isArray(raw?.features) && raw.features.join(',') === FEATURES.join(',')
      const hasWeights = raw?.weights && typeof raw.weights === 'object'
      if (sameOrder && hasWeights) {
        loaded = { weights: normalizeWeights(raw.weights), meta: raw.meta ?? {}, metrics: raw.metrics ?? null }
      }
    }
  } catch {
    loaded = null
  }
  if (file === WEIGHTS_FILE) cache = loaded
  return loaded
}

/** 清缓存（测试用）。 */
export function resetRankerCache() {
  cache = undefined
}

/**
 * 解析本次检索要用的权重。
 * @param {{useTrained?:boolean}} [options]
 */
export function resolveWeights(options = {}) {
  // 只有显式要求才用训练权重：默认行为必须与 v0.1.0 完全一致，
  // 否则一个 json 文件存在就悄悄改变所有检索结果。
  if (options.useTrained !== true) return { ...DEFAULT_WEIGHTS }
  return loadTrainedWeights()?.weights ?? { ...DEFAULT_WEIGHTS }
}
