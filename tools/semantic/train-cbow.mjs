#!/usr/bin/env node
/**
 * 忆匣语义模型 v2：真正的 CBOW 词向量（输入/输出两套可学习嵌入，负采样）。
 *
 *   node tools/semantic/train-cbow.mjs --epochs 3 --dim 256 --window 5 --neg 5
 *
 * 关键点：
 *  - 不是哈希 n-gram：词表是学出来的，输入/输出矩阵都是真实参数；
 *  - 96k 词表 × 256 维 × 2 套 = 49,152,000 参数（<50M）；
 *  - CBOW + 负采样 + 高频词下采样；SGD，稀疏更新，不分配全量梯度；
 *  - 训练/推理分词必须一致（tools/semantic/tokenize.mjs）。
 */
import { createReadStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..', '..')
const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, item, index, all) => {
  if (item.startsWith('--')) pairs.push([item.slice(2), all[index + 1]?.startsWith('--') ? 'true' : all[index + 1]])
  return pairs
}, []))
const DIM = Number(args.dim) || 256
const WINDOW = Math.max(1, Math.min(8, Number(args.window) || 5))
const NEG = Math.max(1, Math.min(15, Number(args.neg) || 5))
const EPOCHS = Math.max(1, Math.min(20, Number(args.epochs) || 3))
const LR0 = Number(args.lr) || 0.05
const SEED = Number(args.seed) || 20261128
const OUT = args.out ? args.out : join(ROOT, 'lib', 'semantic.bin')
const CHECKPOINT = args.checkpoint ? args.checkpoint : join(ROOT, 'lib', 'semantic.checkpoint.bin')
const vocab = JSON.parse(readFileSync(join(ROOT, 'data', 'vocab.json'), 'utf8'))
const corpusBuffer = readFileSync(join(ROOT, 'data', 'corpus.bin'))
const corpus = new Int32Array(corpusBuffer.buffer, corpusBuffer.byteOffset, corpusBuffer.byteLength / 4)
const V = vocab.length
const PARAMS = V * DIM * 2
if (PARAMS > 50_000_000) throw new Error(`参数量 ${PARAMS} 超过 50M，请减小 vocab/dim`)
console.log(JSON.stringify({ vocab: V, dim: DIM, params: PARAMS, tokens: corpus.length, epochs: EPOCHS, window: WINDOW, negatives: NEG }))

/* ---------- 随机 / 负采样 ---------- */
let seed = SEED >>> 0
function rand() { seed = (seed + 0x6D2B79F5) >>> 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
function randInt(n) { return Math.floor(rand() * n) }

const counts = new Float64Array(V)
for (let i = 0; i < corpus.length; i += 1) counts[corpus[i]] += 1
const freq = new Float64Array(V)
let total = 0
for (let i = 1; i < V; i += 1) { freq[i] = Math.pow(counts[i], 0.75); total += freq[i] }
const aliasProb = new Float64Array(V)
const aliasIdx = new Int32Array(V)
{
  const prob = new Float64Array(V)
  const small = [], large = []
  for (let i = 0; i < V; i += 1) { prob[i] = (freq[i] / total) * V; if (prob[i] < 1) small.push(i); else large.push(i) }
  while (small.length && large.length) {
    const s = small.pop(), l = large.pop()
    aliasProb[s] = prob[s]; aliasIdx[s] = l
    prob[l] = prob[l] + prob[s] - 1
    if (prob[l] < 1) small.push(l); else large.push(l)
  }
  while (large.length) { const l = large.pop(); aliasProb[l] = 1; aliasIdx[l] = l }
  while (small.length) { const s = small.pop(); aliasProb[s] = 1; aliasIdx[s] = s }
}
function negative() {
  const i = randInt(V)
  return rand() < aliasProb[i] ? i : aliasIdx[i]
}
const sampleProb = new Float64Array(V)
const SAMPLE_T = 1e-4
for (let i = 1; i < V; i += 1) {
  const f = counts[i] / corpus.length
  sampleProb[i] = Math.min(1, (Math.sqrt(f / SAMPLE_T) + 1) * SAMPLE_T / f)
}

/* ---------- 参数 ---------- */
const input = new Float32Array(V * DIM)
const output = new Float32Array(V * DIM)
const SCALE = 0.5 / DIM
for (let i = 0; i < input.length; i += 1) input[i] = (rand() - 0.5) * 2 * SCALE
for (let i = 0; i < output.length; i += 1) output[i] = 0
const hidden = new Float32Array(DIM)
const hiddenGrad = new Float32Array(DIM)
const context = new Int32Array(WINDOW * 2)
const negatives = new Int32Array(NEG)

function sigmoid(x) { if (x > 30) return 1; if (x < -30) return 0; return 1 / (1 + Math.exp(-x)) }

function trainPair(center, contextCount, lr) {
  hidden.fill(0)
  for (let c = 0; c < contextCount; c += 1) {
    const off = context[c] * DIM
    for (let d = 0; d < DIM; d += 1) hidden[d] += input[off + d]
  }
  const inv = 1 / contextCount
  for (let d = 0; d < DIM; d += 1) hidden[d] *= inv
  hiddenGrad.fill(0)
  for (let n = -1; n < NEG; n += 1) {
    const target = n < 0 ? center : negatives[n]
    const off = target * DIM
    let dot = 0
    for (let d = 0; d < DIM; d += 1) dot += hidden[d] * output[off + d]
    const label = n < 0 ? 1 : 0
    const g = (label - sigmoid(dot)) * lr
    for (let d = 0; d < DIM; d += 1) {
      const outValue = output[off + d]
      hiddenGrad[d] += g * outValue
      output[off + d] = outValue + g * hidden[d]
    }
  }
  for (let c = 0; c < contextCount; c += 1) {
    const off = context[c] * DIM
    for (let d = 0; d < DIM; d += 1) input[off + d] += hiddenGrad[d] * inv
  }
}

function quantize(matrix) {
  const int8 = new Int8Array(matrix.length)
  const scales = new Float32Array(Math.ceil(matrix.length / 128))
  for (let block = 0; block < scales.length; block += 1) {
    const start = block * 128
    let max = 0
    for (let i = start; i < Math.min(start + 128, matrix.length); i += 1) max = Math.max(max, Math.abs(matrix[i]))
    const scale = max / 127 || 1e-8
    scales[block] = scale
    for (let i = start; i < Math.min(start + 128, matrix.length); i += 1) int8[i] = Math.max(-127, Math.min(127, Math.round(matrix[i] / scale)))
  }
  return { int8, scales }
}

function save(path, epoch, tokensSeen, metrics = {}) {
  const qi = quantize(input), qo = quantize(output)
  const vocabBytes = Buffer.from(JSON.stringify(vocab), 'utf8')
  const header = {
    format: 'yixia-semantic', version: 2, dim: DIM, vocab: V, params: PARAMS,
    quant: 'int8-block128', word2vec: 'cbow-negative', window: WINDOW, negatives: NEG,
    epochs: EPOCHS, epoch, tokensSeen, lr: LR0, seed: SEED,
    trainedAt: new Date().toISOString(), vocabBytes: vocabBytes.length, metrics,
    layout: { input: 0, output: qi.int8.length, scalesInput: qi.int8.length + qo.int8.length },
  }
  const headerBytes = Buffer.from(JSON.stringify(header), 'utf8')
  const out = Buffer.concat([
    Buffer.from(`YIXIA-SEM2\n${headerBytes.length}\n`, 'utf8'), headerBytes,
    Buffer.from(`${vocabBytes.length}\n`, 'utf8'), vocabBytes,
    Buffer.from(qi.int8.buffer), Buffer.from(qi.scales.buffer),
    Buffer.from(qo.int8.buffer), Buffer.from(qo.scales.buffer),
  ])
  writeFileSync(path, out)
  const metaPath = `${path}.json`
  writeFileSync(metaPath, `${JSON.stringify(header, null, 2)}\n`)
  console.log(`saved ${path} ${(out.length / 1048576).toFixed(2)}MB epoch=${epoch} tokens=${tokensSeen}`)
}

/* ---------- 主循环 ---------- */
mkdirSync(dirname(OUT), { recursive: true })
const started = Date.now()
let seen = 0
for (let epoch = 1; epoch <= EPOCHS; epoch += 1) {
  const progress = Math.max(0.0001, LR0 * (1 - (epoch - 1) / EPOCHS))
  const lr = progress
  let last = Date.now()
  for (let pos = 0; pos < corpus.length; pos += 1) {
    const center = corpus[pos]
    if (center === 0) continue
    if (sampleProb[center] < rand()) continue
    const start = Math.max(0, pos - WINDOW), end = Math.min(corpus.length, pos + WINDOW + 1)
    let count = 0
    for (let i = start; i < end; i += 1) {
      if (i === pos) continue
      const id = corpus[i]
      if (id === 0) { if (i < pos) count = 0; else break; continue }
      if (sampleProb[id] < rand()) continue
      if (count < context.length) context[count++] = id
    }
    if (count === 0) continue
    for (let n = 0; n < NEG; n += 1) negatives[n] = negative()
    trainPair(center, count, lr)
    seen += 1
    if (seen % 1_000_000 === 0) {
      const rate = seen / ((Date.now() - started) / 1000)
      console.log(`epoch ${epoch} seen ${(seen / 1e6).toFixed(2)}M | ${rate.toFixed(0)} pairs/s | ${((Date.now() - started) / 60000).toFixed(1)}min`)
      save(CHECKPOINT, epoch, seen, { loss: null })
    }
  }
  save(epoch === EPOCHS ? OUT : CHECKPOINT, epoch, seen, {})
}
console.log('DONE', OUT)
