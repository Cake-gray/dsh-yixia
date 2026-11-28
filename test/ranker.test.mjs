import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_WEIGHTS, FEATURES, WEIGHTS_FILE,
  loadTrainedWeights, normalizeWeights, resolveWeights, scoreFeatures,
} from '../lib/ranker.js'
import { scoreRows } from '../lib/search.js'

const here = fileURLToPath(new URL('.', import.meta.url))
const trainer = join(here, '..', 'tools', 'train-ranker.mjs')

test('权重归一化：非负且合计为 1；非法输入回落到手写权重', () => {
  const weights = normalizeWeights({ coverage: 3, tag: -5, phrase: 1 })
  assert.equal(Object.keys(weights).length, FEATURES.length)
  const sum = FEATURES.reduce((total, key) => total + weights[key], 0)
  assert.ok(Math.abs(sum - 1) < 1e-9, `合计应为 1，实际 ${sum}`)
  assert.equal(weights.tag, 0, '负数应被夹到 0')
  assert.deepEqual(normalizeWeights({}), DEFAULT_WEIGHTS)
})

test('默认使用手写权重：没有显式开启就绝不被模型文件影响', () => {
  assert.deepEqual(resolveWeights({}), DEFAULT_WEIGHTS)
  assert.deepEqual(resolveWeights({ useTrained: false }), DEFAULT_WEIGHTS)
})

test('随包发布的模型文件：特征顺序正确、已归一化、先验下限生效', () => {
  assert.ok(existsSync(WEIGHTS_FILE), '应当随包发布 lib/ranker-weights.json')
  const raw = JSON.parse(readFileSync(WEIGHTS_FILE, 'utf8'))
  assert.deepEqual(raw.features, FEATURES)
  const sum = FEATURES.reduce((total, key) => total + raw.weights[key], 0)
  assert.ok(Math.abs(sum - 1) < 1e-9)
  // 先验下限：合成数据里 tag/freshness/confidence 几乎不出现，但不许被压成 0
  for (const key of ['tag', 'freshness', 'confidence']) {
    assert.ok(raw.weights[key] >= DEFAULT_WEIGHTS[key] * 0.5 - 1e-9, `${key} 低于先验下限`)
  }
  assert.equal(raw.metrics.repeat >= 1, true, '必须记录重复轮数')
  assert.equal(typeof raw.metrics.trainedWins, 'number')
  assert.match(raw.meta.caveat, /合成/)
})

test('开启后使用模型权重，且能改变打分', () => {
  const trained = loadTrainedWeights()
  assert.ok(trained !== null)
  const rows = [
    { id: 1, contentNorm: '用户喜欢周五晚上吃火锅，偏好微辣', tagNorm: '饮食', importance: 3, confidence: 3, hits: 0, updatedAt: Date.now() },
    { id: 2, contentNorm: '用户住在杭州，喜欢安静的地方', tagNorm: '生活', importance: 3, confidence: 3, hits: 0, updatedAt: Date.now() },
  ]
  const hand = scoreRows(rows, '火锅 周五', { minScore: 0 })
  const model = scoreRows(rows, '火锅 周五', { minScore: 0, useTrained: true })
  assert.equal(model[0].id, 1)
  assert.notEqual(hand[0].score, model[0].score, '两组权重应给出不同分数')
})

test('scoreFeatures 是纯线性组合', () => {
  const features = { coverage: 1, tag: 0, phrase: 0, freshness: 0, importance: 0, usage: 0, confidence: 0 }
  assert.equal(scoreFeatures(DEFAULT_WEIGHTS, features), DEFAULT_WEIGHTS.coverage)
  assert.equal(scoreFeatures(DEFAULT_WEIGHTS, { coverage: 0 }), 0)
})

test('训练可复现：同一种子跑两次得到完全相同的权重', () => {
  const dir = mkdtempSync(join(here, '.train-'))
  try {
    const outA = join(dir, 'a.json')
    const outB = join(dir, 'b.json')
    const argv = ['--seed', '424242', '--epochs', '60', '--repeat', '1', '--out']
    execFileSync(process.execPath, [trainer, ...argv, outA], { stdio: 'ignore' })
    execFileSync(process.execPath, [trainer, ...argv, outB], { stdio: 'ignore' })
    const a = JSON.parse(readFileSync(outA, 'utf8'))
    const b = JSON.parse(readFileSync(outB, 'utf8'))
    assert.deepEqual(a.weights, b.weights)
    assert.deepEqual(a.metrics, b.metrics)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
