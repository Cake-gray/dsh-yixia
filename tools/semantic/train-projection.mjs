#!/usr/bin/env node
/**
 * 训练一个 300×300 的查询投影（+偏置），把问题向量映射到文档向量空间。
 * 词向量冻结，只训练 90,300 个参数；用通用语义对做对比学习。
 *
 *   node tools/semantic/train-projection.mjs --model lib/semantic.bin --pairs data/pairs.tsv
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SemanticModel } from '../../lib/semantic.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..', '..')
const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, item, index, all) => {
  if (item.startsWith('--')) pairs.push([item.slice(2), all[index + 1]?.startsWith('--') ? 'true' : all[index + 1]])
  return pairs
}, []))
const modelPath = args.model ? args.model : join(ROOT, 'lib', 'semantic.checkpoint.bin')
const pairsPath = args.pairs ? args.pairs : join(ROOT, 'data', 'pairs.tsv')
const OUT = args.out ? args.out : join(ROOT, 'lib', 'semantic.proj.json')
const model = new SemanticModel(readFileSync(modelPath))
const dim = model.dim
const pairs = readFileSync(pairsPath, 'utf8').split('\n').map((line) => line.split('\t')).filter((row) => row.length === 2 && row[0].trim() && row[1].trim())
if (pairs.length < 4) throw new Error('语义对太少')
const qs = pairs.map(([q]) => model.embed(q)).filter(Boolean)
const ds = pairs.map(([, d]) => model.embed(d)).filter(Boolean)
if (qs.length !== pairs.length || ds.length !== pairs.length) throw new Error('有句子无法编码')
console.log(JSON.stringify({ pairs: pairs.length, dim, params: dim * dim + dim }))

const W = new Float32Array(dim * dim)
const b = new Float32Array(dim)
for (let i = 0; i < dim; i += 1) W[i * dim + i] = 1
let seed = 20261128
function rand() { seed = (seed + 0x6D2B79F5) >>> 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
function normalize(v) { let n = 0; for (const x of v) n += x * x; n = Math.sqrt(n) || 1; return v.map((x) => x / n) }
function logitsFor(qi) {
  const z = new Float32Array(dim)
  for (let r = 0; r < dim; r += 1) { let sum = b[r]; for (let c = 0; c < dim; c += 1) sum += W[r * dim + c] * qs[qi][c]; z[r] = sum }
  return normalize(Array.from(z))
}
const LR = 0.05
const TEMP = 0.15
for (let epoch = 0; epoch < 800; epoch += 1) {
  for (let qi = 0; qi < qs.length; qi += 1) {
    const p = logitsFor(qi)
    const logits = ds.map((d) => { let sum = 0; for (let k = 0; k < dim; k += 1) sum += p[k] * d[k]; return sum / TEMP })
    let max = -Infinity; for (const x of logits) max = Math.max(max, x)
    const exps = logits.map((x) => Math.exp(x - max)); const total = exps.reduce((a, x) => a + x, 0)
    const probs = exps.map((x) => x / total)
    const dLdp = new Float32Array(dim)
    for (let j = 0; j < ds.length; j += 1) {
      const grad = (probs[j] - (j === qi ? 1 : 0)) / TEMP
      if (grad === 0) continue
      const d = ds[j]
      for (let k = 0; k < dim; k += 1) dLdp[k] += grad * d[k]
    }
    // backprop through L2 normalize
    let dot = 0; for (let k = 0; k < dim; k += 1) dot += p[k] * dLdp[k]
    const dz = new Float32Array(dim)
    for (let k = 0; k < dim; k += 1) dz[k] = dLdp[k] - dot * p[k]
    const q = qs[qi]
    for (let r = 0; r < dim; r += 1) {
      const g = -LR * dz[r]
      if (g === 0) continue
      for (let c = 0; c < dim; c += 1) W[r * dim + c] += g * q[c]
      b[r] += g
    }
  }
  if (epoch % 200 === 0) {
    let correct = 0
    for (let qi = 0; qi < qs.length; qi += 1) {
      const p = logitsFor(qi)
      let best = 0, score = -Infinity
      for (let j = 0; j < ds.length; j += 1) { let sum = 0; for (let k = 0; k < dim; k += 1) sum += p[k] * ds[j][k]; if (sum > score) { score = sum; best = j } }
      if (best === qi) correct += 1
    }
    console.log(`epoch ${epoch} train_top1 ${(correct / qs.length).toFixed(3)}`)
  }
}
// 量化投影：每 128 个一个 scale
const quant = (matrix) => {
  const int8 = new Int8Array(matrix.length)
  const scales = new Float32Array(Math.ceil(matrix.length / 128))
  for (let block = 0; block < scales.length; block += 1) {
    let max = 0
    for (let i = block * 128; i < Math.min(matrix.length, block * 128 + 128); i += 1) max = Math.max(max, Math.abs(matrix[i]))
    const scale = max / 127 || 1e-8
    scales[block] = scale
    for (let i = block * 128; i < Math.min(matrix.length, block * 128 + 128); i += 1) int8[i] = Math.max(-127, Math.min(127, Math.round(matrix[i] / scale)))
  }
  return { int8: Array.from(int8), scales: Array.from(scales) }
}
writeFileSync(OUT, JSON.stringify({ format: 'yixia-proj', version: 1, dim, params: dim * dim + dim, W: quant(W), b: quant(b), pairs: pairs.length }))
console.log('saved', OUT)
