#!/usr/bin/env node
/**
 * 从中文维基 JSONL 抽取纯文本，写到 data/wiki.txt。
 *   node tools/semantic/extract-wiki.mjs --input data/web/wikipedia_zh.jsonl --bytes 100000000
 */
import { createReadStream, createWriteStream, statSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..', '..')
const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, item, index, all) => {
  if (item.startsWith('--')) pairs.push([item.slice(2), all[index + 1]?.startsWith('--') ? 'true' : all[index + 1]])
  return pairs
}, []))
const input = args.input ? resolve(args.input) : join(ROOT, 'data', 'web', 'wikipedia_zh.jsonl')
const target = Math.max(1_000_000, Number(args.bytes) || 100_000_000)
const out = args.out ? resolve(args.out) : join(ROOT, 'data', 'wiki.txt')
const writer = createWriteStream(out, { encoding: 'utf8' })
let written = 0
let lines = 0
const reader = createInterface({ input: createReadStream(input, 'utf8'), crlfDelay: Infinity })
for await (const line of reader) {
  if (written >= target) break
  let item
  try { item = JSON.parse(line) } catch { continue }
  const text = String(item.text ?? '')
    .replace(/【[^】]*】/g, '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\[\d+\]/g, '')
    .replace(/[ \t]+/g, ' ')
    .trim()
  if (text.length < 50) continue
  const chunk = `${item.title ?? ''}\n${text}\n`
  writer.write(chunk)
  written += Buffer.byteLength(chunk, 'utf8')
  lines += 1
}
writer.end()
writer.on('finish', () => console.log(JSON.stringify({ out, bytes: written, articles: lines })))
