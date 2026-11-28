#!/usr/bin/env node
/**
 * 训练忆匣的排序权重（7 维线性模型，不是语言模型）。
 *
 *   node tools/train-ranker.mjs [--out lib/ranker-weights.json] [--epochs 300] [--seed 20261128] [--repeat 5]
 *
 * 做法：
 *  1. 内置合成语料（40 条中文记忆），查询 = 目标记忆里的真实片段。
 *  2. 正样本 = 目标记忆；负样本 = 同一条查询下的其他记忆。按记忆分组切分训练/留出集，
 *     避免同一条记忆的片段横跨两边造成泄漏。
 *  3. pairwise logistic（RankNet）梯度下降直接优化排序；权重约束非负并归一化，
 *     保持 score 落在 0~1，不破坏 minScore 阈值语义。
 *  4. 留出集分两组评测：
 *     - easy：目标记忆的片段查询（多数模型都能排对，容易撞天花板）
 *     - hard：用高频词当查询（这个词出现在很多条记忆里，光靠命中分不开，权重配比才起作用）
 *  5. --repeat N 用不同随机种子重复 N 轮，报告均值与胜率。
 *     单轮 20 多条查询的差异很可能是噪声，不看重复结果就是在自欺。
 *
 * 特征计算直接导入 lib/search.js 的 buildContext / featuresOfRow：
 * 训练与线上必须逐字一致，否则学出来的权重没有意义。
 *
 * 说明（不吹）：这是合成数据上学出来的东西，优化的只是"已知特征之间怎么配比"。
 * 它不会带来语义搜索，也不会让从未出现过的说法被召回；真实效果只能用你自己的库另测。
 */

import { writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildContext, featuresOfRow } from '../lib/search.js'
import { DEFAULT_WEIGHTS, FEATURES, normalizeWeights, scoreFeatures } from '../lib/ranker.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_OUT = join(HERE, '..', 'lib', 'ranker-weights.json')

function argsOf(argv) {
  const out = {}
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index]
    if (!item.startsWith('--')) continue
    out[item.slice(2)] = argv[index + 1] !== undefined && !argv[index + 1].startsWith('--') ? argv[++index] : 'true'
  }
  return out
}

const args = argsOf(process.argv.slice(2))
const OUT = args.out ? resolve(args.out) : DEFAULT_OUT
const EPOCHS = Math.max(20, Math.min(3000, Number(args.epochs) || 300))
const SEED = Number(args.seed) || 20261128
const REPEAT = Math.max(1, Math.min(20, Number(args.repeat) || 5))

const DAY = 86_400_000
const NOW = Date.parse('2026-11-28T00:00:00Z')

/* ---------------- 合成语料 ---------------- */
const CORPUS = [
  ["周五晚上适合吃火锅，微辣锅底更受欢迎", "preference", ["饮食"]],
  ["早餐可以喝豆浆配油条，也可以吃面包", "preference", ["饮食"]],
  ["春天适合去公园散步，花开得正好", "event", ["生活"]],
  ["坐地铁比开车更快，早高峰要预留时间", "lesson", ["通勤"]],
  ["图书馆周一闭馆，借书前先查开放时间", "fact", ["生活"]],
  ["咖啡喝多了晚上容易睡不着", "fact", ["健康"]],
  ["每周整理一次桌面，找文件会快很多", "preference", ["效率"]],
  ["旅行前把证件和充电器放在同一个袋子里", "lesson", ["旅行"]],
  ["这本书讲的是一个人在陌生城市重新开始", "fact", ["阅读"]],
  ["雨天出门要带伞，鞋子最好防水", "lesson", ["生活"]],
  ["做饭时先备好材料，火候更容易控制", "lesson", ["烹饪"]],
  ["番茄炒蛋要先把鸡蛋炒到半熟再盛出", "fact", ["烹饪"]],
  ["手机电量低于百分之二十就该充电", "preference", ["设备"]],
  ["写代码前先把需求拆成小步骤", "lesson", ["技术"]],
  ["提交信息写清楚改了什么，比写“修复”有用", "preference", ["技术"]],
  ["测试失败时先看最小复现，不要同时改三处", "lesson", ["技术"]],
  ["项目文档放在仓库里，换电脑也能找到", "preference", ["项目"]],
  ["会议前把要讨论的问题列出来，避免跑题", "lesson", ["工作"]],
  ["每周留一段不被打扰的时间做深度工作", "preference", ["工作"]],
  ["长时间看屏幕要注意休息和眨眼", "fact", ["健康"]],
  ["睡前把第二天的衣服准备好", "preference", ["作息"]],
  ["房间通风十分钟，空气会好很多", "lesson", ["生活"]],
  ["买东西前先列清单，能少买很多没用的", "preference", ["消费"]],
  ["冰箱里的剩菜最好两天内吃完", "fact", ["饮食"]],
  ["运动前热身，运动后拉伸", "preference", ["运动"]],
  ["跑步从短距离开始，不要一上来就加量", "lesson", ["运动"]],
  ["学新东西时先做一个能跑起来的小例子", "lesson", ["学习"]],
  ["背单词要重复，间隔比一次背很多更有效", "lesson", ["学习"]],
  ["把待办写下来，脑子就能空出来想别的", "preference", ["效率"]],
  ["整理照片时按日期分文件夹", "preference", ["生活"]],
  ["旧电池不要扔进普通垃圾桶", "fact", ["环保"]],
  ["夏天开空调设二十六度比较省电", "fact", ["家用"]],
  ["洗衣机洗完衣服要及时晾，不然会有味道", "lesson", ["家用"]],
  ["出门前检查钥匙、手机和钱包", "preference", ["生活"]],
  ["地图上看很近的路，走起来可能要多绕一圈", "lesson", ["旅行"]],
  ["拍照时把主体放在画面三分之一处更自然", "lesson", ["摄影"]],
  ["听播客可以调成一点二倍速，信息密度更高", "preference", ["学习"]],
  ["遇到不懂的词先记下来，回头一起查", "lesson", ["学习"]],
  ["把常用的网址收藏成书签，不要只靠搜索", "preference", ["效率"]],
  ["每月检查一次订阅服务，避免忘了取消", "preference", ["消费"]],
]

const ROWS = CORPUS.map(([content, kind, tags], index) => ({
  id: index + 1,
  kind,
  tags,
  contentNorm: content.normalize('NFKC').toLowerCase(),
  tagNorm: tags.join(' ').normalize('NFKC').toLowerCase(),
  importance: 2 + (index % 4),
  confidence: 2 + (index % 3),
  hits: index % 5,
  updatedAt: NOW - ((index * 7) % 120) * DAY,
}))

/** 换说法的查询：故意不含正文原词，用来暴露关键词检索的天花板。 */
const PARAPHRASE = { 火锅: ['麻辣锅', '涮锅'], 咖啡: ['拿铁', '咖啡因'], 猫: ['猫咪', '宠物'], 旅行: ['出游', '旅游'], 密码: ['口令', '凭据'], 羽毛球: ['球拍类'], 学习: ['学点东西'] }

function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** 一次完整的"造样本 → 训练 → 评测"。随机源全部来自 seed，可复现。 */
function runOnce(seed) {
  const rand = mulberry32(seed)
  const pick = (list) => list[Math.floor(rand() * list.length)]

  function snippetQuery(text) {
    const chars = [...text.replace(/[，。、；：（）「」]/gu, ' ')]
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const size = 2 + Math.floor(rand() * 3)
      const start = Math.floor(rand() * Math.max(1, chars.length - size))
      const piece = chars.slice(start, start + size).join('').trim()
      if (piece.length >= 2 && !/\s/u.test(piece) && /[\u4e00-\u9fff]/u.test(piece)) return piece
    }
    return text.slice(0, 3)
  }

  function paraphraseQuery(text) {
    for (const [key, values] of Object.entries(PARAPHRASE)) {
      if (text.includes(key) && rand() < 0.5) return pick(values)
    }
    return null
  }

  // 按记忆分组切分，防止同一条记忆的片段横跨训练/留出集
  const ids = ROWS.map((row) => row.id).sort(() => (rand() < 0.5 ? -1 : 1))
  const holdoutCount = Math.max(1, Math.round(ROWS.length * 0.25))
  const holdoutIds = new Set(ids.slice(0, holdoutCount))
  const trainIds = ids.filter((id) => !holdoutIds.has(id))
  const byId = new Map(ROWS.map((row) => [row.id, row]))

  const samplesFor = (list, perMemory) => {
    const out = []
    for (const id of list) {
      const row = byId.get(id)
      for (let repeat = 0; repeat < perMemory; repeat += 1) {
        const paraphrase = paraphraseQuery(row.contentNorm)
        out.push({ query: paraphrase ?? snippetQuery(row.contentNorm), positiveId: id, paraphrase: paraphrase !== null })
      }
    }
    return out
  }

  const trainQueries = samplesFor(trainIds, 2)
  const holdoutQueries = samplesFor([...holdoutIds], 2)

  // 难点样本：高频词查询，光靠命中覆盖率分不开，权重配比才起作用
  const freq = new Map()
  for (const row of ROWS) {
    const grams = new Set([...row.contentNorm.matchAll(/[\u4e00-\u9fff]{2}/gu)].map((match) => match[0]))
    for (const gram of grams) freq.set(gram, (freq.get(gram) ?? 0) + 1)
  }
  const hardQueries = []
  for (const [term, count] of freq) {
    if (count < 4) continue
    const containing = ROWS.filter((row) => row.contentNorm.includes(term))
    if (containing.length < 2) continue
    for (let repeat = 0; repeat < 3; repeat += 1) hardQueries.push({ query: term, positiveId: pick(containing).id })
  }

  // 训练对：正样本 + 3 个负样本
  const pairs = []
  for (const sample of trainQueries) {
    const ctx = buildContext(ROWS, sample.query)
    if (ctx === null) continue
    const positive = []
    const negatives = []
    for (const row of ROWS) {
      const detail = featuresOfRow(ctx, row, NOW)
      if (!detail.hit) continue
      if (row.id === sample.positiveId) positive.push(detail.features)
      else negatives.push(detail.features)
    }
    if (positive.length === 0) continue
    for (let index = 0; index < 3 && negatives.length > 0; index += 1) {
      pairs.push([positive[0], negatives[Math.floor(rand() * negatives.length)]])
    }
  }
  if (pairs.length === 0) throw new Error('没有构造出训练对')

  // pairwise logistic 梯度下降
  let weights = { ...DEFAULT_WEIGHTS }
  for (let epoch = 0; epoch < EPOCHS; epoch += 1) {
    const grad = Object.fromEntries(FEATURES.map((key) => [key, 0]))
    for (const [positive, negative] of pairs) {
      const margin = scoreFeatures(weights, positive) - scoreFeatures(weights, negative)
      const slope = -1 / (1 + Math.exp(margin))
      for (const key of FEATURES) grad[key] += slope * ((positive[key] ?? 0) - (negative[key] ?? 0))
    }
    for (const key of FEATURES) {
      weights[key] -= (0.6 * grad[key]) / pairs.length
      if (!Number.isFinite(weights[key]) || weights[key] < 0) weights[key] = 0
    }
    weights = normalizeWeights(weights)
  }
  /**
   * 先验下限：合成数据里查询都是正文片段，标签/新鲜度/置信度几乎不出现，
   * 模型就会把它们压成 0。放到真实使用里，"按标签搜""近期优先"会直接失效。
   * 所以每个权重不得低于手写值的 50%——数据评不出来的维度，不许被训练抹掉。
   */
  const priorFloor = (raw, ratio = 0.5) => {
    const normalized = normalizeWeights(raw)
    // 先把"下限份额"发下去，剩下的质量按训练权重按比例分。
    // 这样归一化之后每个权重仍然 >= 下限；若先取 max 再归一化，缩放会把下限冲掉。
    const floors = {}
    let floorSum = 0
    for (const key of FEATURES) {
      floors[key] = DEFAULT_WEIGHTS[key] * ratio
      floorSum += floors[key]
    }
    const remaining = Math.max(0, 1 - floorSum)
    const out = {}
    for (const key of FEATURES) out[key] = floors[key] + remaining * normalized[key]
    return normalizeWeights(out)
  }
  const trainedRaw = normalizeWeights(weights)
  const trained = priorFloor(trainedRaw)

  function evaluate(queries, candidate) {
    let mrr = 0
    let recall1 = 0
    let recall3 = 0
    for (const sample of queries) {
      const ctx = buildContext(ROWS, sample.query)
      const ranked = []
      if (ctx !== null) {
        for (const row of ROWS) {
          const detail = featuresOfRow(ctx, row, NOW)
          if (!detail.hit) continue
          ranked.push({ id: row.id, score: scoreFeatures(candidate, detail.features) })
        }
      }
      ranked.sort((a, b) => b.score - a.score)
      const position = ranked.findIndex((item) => item.id === sample.positiveId)
      if (position === 0) recall1 += 1
      if (position >= 0 && position < 3) recall3 += 1
      if (position >= 0) mrr += 1 / (position + 1)
    }
    const total = Math.max(1, queries.length)
    return {
      queries: queries.length,
      mrr: Number((mrr / total).toFixed(4)),
      recall1: Number((recall1 / total).toFixed(4)),
      recall3: Number((recall3 / total).toFixed(4)),
    }
  }

  const combined = (easy, hard) => {
    const total = Math.max(1, easy.queries + hard.queries)
    return {
      queries: easy.queries + hard.queries,
      mrr: Number(((easy.mrr * easy.queries + hard.mrr * hard.queries) / total).toFixed(4)),
      recall1: Number(((easy.recall1 * easy.queries + hard.recall1 * hard.queries) / total).toFixed(4)),
      recall3: Number(((easy.recall3 * easy.queries + hard.recall3 * hard.queries) / total).toFixed(4)),
    }
  }

  const easyBaseline = evaluate(holdoutQueries, DEFAULT_WEIGHTS)
  const easyTrained = evaluate(holdoutQueries, trained)
  const hardBaseline = evaluate(hardQueries, DEFAULT_WEIGHTS)
  const hardTrained = evaluate(hardQueries, trained)

  return {
    weights: trained,
    weightsRaw: trainedRaw,
    trainingPairs: pairs.length,
    holdoutMemories: holdoutIds.size,
    easyBaseline, easyTrained, hardBaseline, hardTrained,
    easyCount: holdoutQueries.length,
    hardCount: hardQueries.length,
    overallBaseline: combined(easyBaseline, hardBaseline),
    overallTrained: combined(easyTrained, hardTrained),
  }
}

/* ---------------- 多轮重复 ---------------- */
const runs = []
for (let index = 0; index < REPEAT; index += 1) runs.push(runOnce(SEED + index * 7919))

const mean = (values) => Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(4))
const summarize = (pickFn) => ({
  mrr: mean(runs.map((run) => pickFn(run).mrr)),
  recall1: mean(runs.map((run) => pickFn(run).recall1)),
  recall3: mean(runs.map((run) => pickFn(run).recall3)),
})

const baselineSummary = summarize((run) => run.overallBaseline)
const trainedSummary = summarize((run) => run.overallTrained)
const wins = runs.filter((run) => run.overallTrained.mrr > run.overallBaseline.mrr).length
const losses = runs.filter((run) => run.overallTrained.mrr < run.overallBaseline.mrr).length

// 导出权重：取第一轮（seed 固定，可复现）
const chosen = runs[0]

const payload = {
  model: 'yixia-linear-ranker',
  version: 1,
  features: FEATURES,
  weights: chosen.weights,
  weightsRaw: chosen.weightsRaw,
  priorFloorRatio: 0.5,
  meta: {
    trainedAt: new Date(NOW).toISOString(),
    seed: SEED,
    repeat: REPEAT,
    epochs: EPOCHS,
    trainingPairs: chosen.trainingPairs,
    holdoutMemories: chosen.holdoutMemories,
    dataset: '内置合成语料（40 条）；查询为目标记忆片段，另加高频词难样本',
    caveat: '合成数据只用于调整已知特征的配比。单轮 20 多条查询的差异可能是噪声，所以看 repeat 的均值与胜率，不要只看某一轮。权重按手写值的 50% 设了先验下限，避免数据里少见的特征被压成 0。',
  },
  metrics: {
    repeat: REPEAT,
    meanOverall: { baselineHandWeights: baselineSummary, trainedWeights: trainedSummary },
    perRun: runs.map((run, index) => ({
      seed: SEED + index * 7919,
      easy: { baseline: run.easyBaseline, trained: run.easyTrained, queries: run.easyCount },
      hard: { baseline: run.hardBaseline, trained: run.hardTrained, queries: run.hardCount },
      overall: { baseline: run.overallBaseline, trained: run.overallTrained },
    })),
    trainedWins: wins,
    trainedLosses: losses,
    ties: REPEAT - wins - losses,
  },
}

writeFileSync(OUT, `${JSON.stringify(payload, null, 2)}\n`)

console.log(JSON.stringify({
  out: OUT,
  repeat: REPEAT,
  weights: chosen.weights,
  weightsRaw: chosen.weightsRaw,
  meanOverall: payload.metrics.meanOverall,
  deltaMrr: Number((trainedSummary.mrr - baselineSummary.mrr).toFixed(4)),
  deltaRecall1: Number((trainedSummary.recall1 - baselineSummary.recall1).toFixed(4)),
  wins, losses, ties: REPEAT - wins - losses,
}, null, 2))
