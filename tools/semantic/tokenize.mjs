/**
 * 忆匣语义模型的分词。
 *
 * 训练：用 jieba 词典做 DP 最大概率分词（词级 token），这样词向量才能学到“火锅/热”、
 * “通勤/上下班”这类语义关系，而不是字符 n-gram 的字形相似。
 *
 * 推理：只依赖模型自带的词表做最长匹配，不再需要 5MB 的 jieba 词典。
 * 训练/推理的分词结果可能略有差异，但模型词表就是训练语料里的词，覆盖足够。
 */
import { readFileSync } from 'node:fs'

const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/
const LATIN = /[a-z0-9]/
export const EOS = '<eos>'
export const UNKNOWN = '<unk>'

/** 字符级兜底（旧的 char+bigram 分词；仅用于对比/测试）。 */
export function tokenizeChars(text) {
  const norm = String(text ?? '').normalize('NFKC').toLowerCase()
  const out = []
  let index = 0
  while (index < norm.length) {
    const char = norm[index]
    if (CJK.test(char)) {
      out.push(char)
      if (index + 1 < norm.length && CJK.test(norm[index + 1])) out.push(char + norm[index + 1])
      index += 1
    } else if (LATIN.test(char)) {
      let end = index
      while (end < norm.length && LATIN.test(norm[end])) end += 1
      out.push(norm.slice(index, end))
      index = end
    } else {
      index += 1
    }
  }
  return out
}

export function sentencesOf(text) {
  return String(text ?? '')
    .replace(/<[^>]*>/g, ' ')
    .split(/[。！？!?；;\n\r]+/u)
    .map((sentence) => sentence.replace(/^[^：:]{0,24}[：:]/u, '').trim())
    .filter((sentence) => sentence.length >= 4)
}

/** 读取 jieba dict.txt → 词频表。 */
export function loadJiebaDict(path) {
  const words = new Map()
  let total = 0
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (line === '' || line.startsWith('#')) continue
    const space = line.indexOf(' ')
    if (space <= 0) continue
    const word = line.slice(0, space)
    const freq = Number(line.slice(space + 1, line.indexOf(' ', space + 1) < 0 ? undefined : line.indexOf(' ', space + 1)))
    if (!Number.isFinite(freq) || freq <= 0 || word.length === 0) continue
    if (word.includes(' ') || /[\u0000-\u001f]/u.test(word)) continue
    const norm = word.normalize('NFKC').toLowerCase()
    words.set(norm, (words.get(norm) ?? 0) + freq)
    total += freq
  }
  let maxLen = 2
  for (const word of words.keys()) if (word.length > maxLen) maxLen = word.length
  return { words, total, maxLen: Math.min(12, maxLen) }
}


/** 在词典上做 DP，返回词级 token。 */
export function segment(text, dict) {
  const norm = String(text ?? '').normalize('NFKC').toLowerCase()
  const out = []
  let index = 0
  while (index < norm.length) {
    const char = norm[index]
    if (LATIN.test(char)) {
      let end = index
      while (end < norm.length && LATIN.test(norm[end])) end += 1
      out.push(norm.slice(index, end))
      index = end
      continue
    }
    if (!CJK.test(char)) { index += 1; continue }
    let end = index
    while (end < norm.length && CJK.test(norm[end])) end += 1
    const run = norm.slice(index, end)
    const n = run.length
    const score = new Float64Array(n + 1)
    const choice = new Int32Array(n + 1)
    score[n] = 0
    const unknown = Math.log(1 / Math.max(1, dict.total)) - 3
    for (let i = n - 1; i >= 0; i -= 1) {
      let best = -Infinity
      let bestLen = 1
      const maxLen = Math.min(dict.maxLen, n - i)
      for (let len = 1; len <= maxLen; len += 1) {
        const word = run.slice(i, i + len)
        const freq = dict.words.get(word) ?? 0
        const value = (freq > 0 ? Math.log(freq / dict.total) : (len === 1 ? unknown : -Infinity)) + score[i + len]
        if (value > best) { best = value; bestLen = len }
      }
      score[i] = best
      choice[i] = bestLen
    }
    for (let i = 0; i < n;) { const len = choice[i] || 1; out.push(run.slice(i, i + len)); i += len }
    index = end
  }
  return out
}

/** 推理用：只依赖模型词表做最长匹配，避免携带词典。 */
export function segmentWithVocab(text, vocabMap, maxLen = 8) {
  const norm = String(text ?? '').normalize('NFKC').toLowerCase()
  const out = []
  let index = 0
  while (index < norm.length) {
    const char = norm[index]
    if (LATIN.test(char)) {
      let end = index
      while (end < norm.length && LATIN.test(norm[end])) end += 1
      const word = norm.slice(index, end)
      if (vocabMap.has(word)) out.push(word)
      index = end
      continue
    }
    if (!CJK.test(char)) { index += 1; continue }
    let end = index
    while (end < norm.length && CJK.test(norm[end])) end += 1
    const run = norm.slice(index, end)
    const n = run.length
    const best = new Int32Array(n + 1).fill(-1)
    const choice = new Int32Array(n + 1).fill(1)
    best[n] = 0
    for (let i = n - 1; i >= 0; i -= 1) {
      let bestLen = 0
      const limit = Math.min(maxLen, n - i)
      for (let len = 1; len <= limit; len += 1) {
        const word = run.slice(i, i + len)
        if (!vocabMap.has(word)) continue
        if (best[i + len] < 0) continue
        if (len > bestLen) { bestLen = len; choice[i] = len; best[i] = best[i + len] + len * 10 }
      }
      if (bestLen === 0) {
        // 词表没有这个词：退化为单字（如果单字在词表里）；否则跳过。
        if (vocabMap.has(run[i])) { choice[i] = 1; best[i] = best[i + 1] + 1 } else { choice[i] = 1; best[i] = best[i + 1] }
      }
    }
    for (let i = 0; i < n;) {
      const len = choice[i] || 1
      const word = run.slice(i, i + len)
      if (vocabMap.has(word)) out.push(word)
      i += len
    }
    index = end
  }
  return out
}

/** 最长匹配分词：比 DP 快，适合百万级语料；语义质量略低。 */
export function segmentGreedy(text, dict) {
  const norm = String(text ?? '').normalize('NFKC').toLowerCase()
  const out = []
  let index = 0
  while (index < norm.length) {
    const char = norm[index]
    if (LATIN.test(char)) {
      let end = index
      while (end < norm.length && LATIN.test(norm[end])) end += 1
      out.push(norm.slice(index, end))
      index = end
      continue
    }
    if (!CJK.test(char)) { index += 1; continue }
    let end = index
    while (end < norm.length && CJK.test(norm[end])) end += 1
    const run = norm.slice(index, end)
    let i = 0
    while (i < run.length) {
      let matched = 0
      const limit = Math.min(dict.maxLen, run.length - i)
      for (let len = limit; len >= 1; len -= 1) {
        const word = run.slice(i, i + len)
        if (dict.words.has(word)) { out.push(word); matched = len; break }
      }
      if (matched === 0) { out.push(run[i]); matched = 1 }
      i += matched
    }
    index = end
  }
  return out
}
