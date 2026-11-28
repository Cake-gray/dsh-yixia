#!/usr/bin/env node
/**
 * 准备语料：分词、词表、编码。输出 data/corpus.bin + data/vocab.json。
 *
 *   node tools/semantic/prepare.mjs --corpus <中文语料> [--seed data/seed.txt] [--vocab 96000]
 */
import { createReadStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EOS, loadJiebaDict, segmentGreedy, sentencesOf } from './tokenize.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..', '..')
const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, item, index, all) => {
  if (item.startsWith('--')) pairs.push([item.slice(2), all[index + 1]?.startsWith('--') ? 'true' : all[index + 1]])
  return pairs
}, []))
const corpusPath = args.corpus ? resolve(args.corpus) : ''
if (!corpusPath || !existsSync(corpusPath)) throw new Error('需要 --corpus <中文语料>')
const seedPath = args.seed ? resolve(args.seed) : join(ROOT, 'data', 'seed.txt')
const maxVocab = Math.max(1000, Math.min(120000, Number(args.vocab) || 96000))
const dictPath = args.dict ? resolve(args.dict) : join(ROOT, 'data', 'jieba-dict.txt')
const dict = loadJiebaDict(dictPath)
for (const word of ['毛孩子', '上下班', '敲键盘', '写代码', '通勤', '机箱', '处理器', '显示器', '屏幕', '火锅', '东西', '规格', '游戏', '地铁', '号线', '电脑', '配置', '显卡', '内存', '硬盘', '主机', '屏']) {
  if (!dict.words.has(word)) { dict.words.set(word, 100000); dict.total += 100000 }
}
const outDir = join(ROOT, 'data')
mkdirSync(outDir, { recursive: true })

const counts = new Map()
let sentenceCount = 0
let tokenCount = 0

async function addText(text) {
  for (const sentence of sentencesOf(text)) {
    const tokens = segmentGreedy(sentence, dict)
    if (tokens.length < 2) continue
    sentenceCount += 1
    for (const token of tokens) {
      counts.set(token, (counts.get(token) || 0) + 1)
      tokenCount += 1
    }
  }
}

const reader = createInterface({ input: createReadStream(corpusPath, 'utf8'), crlfDelay: Infinity })
for await (const line of reader) await addText(line)
if (existsSync(seedPath)) await addText(readFileSync(seedPath, 'utf8'))

const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, maxVocab - 1)
const vocab = [EOS, ...ranked.map(([token]) => token)]
const vocabMap = new Map(vocab.map((token, index) => [token, index]))
const ids = []
const sentenceOffsets = []
async function encodeFile(path) {
  const lines = createInterface({ input: createReadStream(path, 'utf8'), crlfDelay: Infinity })
  for await (const line of lines) {
    for (const sentence of sentencesOf(line)) {
      const tokens = segmentGreedy(sentence, dict)
      const row = []
      for (const token of tokens) {
        const id = vocabMap.get(token)
        if (id !== undefined) row.push(id)
      }
      if (row.length < 2) continue
      sentenceOffsets.push(ids.length)
      for (const id of row) ids.push(id)
      ids.push(0)
    }
  }
}
await encodeFile(corpusPath)
if (existsSync(seedPath)) {
  const text = readFileSync(seedPath, 'utf8')
  for (const sentence of sentencesOf(text)) {
    const tokens = segmentGreedy(sentence, dict)
    const row = []
    for (const token of tokens) { const id = vocabMap.get(token); if (id !== undefined) row.push(id) }
    if (row.length < 2) continue
    sentenceOffsets.push(ids.length)
    for (const id of row) ids.push(id)
    ids.push(0)
  }
}

const corpus = Int32Array.from(ids)
writeFileSync(join(outDir, 'corpus.bin'), Buffer.from(corpus.buffer))
writeFileSync(join(outDir, 'vocab.json'), `${JSON.stringify(vocab)}\n`)
writeFileSync(join(outDir, 'meta.json'), `${JSON.stringify({
  vocab: vocab.length,
  maxVocab,
  sentences: sentenceOffsets.length,
  sourceSentences: sentenceCount,
  sourceTokens: tokenCount,
  encodedTokens: corpus.length,
  dim: Number(args.dim) || 256,
  corpusPath,
  seedPath: existsSync(seedPath) ? seedPath : null,
}, null, 2)}\n`)
console.log(JSON.stringify({ vocab: vocab.length, sentences: sentenceOffsets.length, encodedTokens: corpus.length, bytes: corpus.byteLength }))
