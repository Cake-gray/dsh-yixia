/**
 * 记忆健康报告：把"库里有什么问题"算成一份结构化清单。
 *
 * 检查项都是可判定的，不做语义理解：
 *  - 过期未清理 / 静音堆积 / 待复核到期 / 低置信
 *  - 近似重复（字符三元组 Jaccard 高），这类通常就是**冲突或冗余**的候选
 *  - 正文含疑似敏感信息（复用 sensitive.js）
 *  - 没有标签（检索时少了标签加权）
 *
 * 纯函数、无 I/O：输入是解密后的行，输出是报告。这样 CLI 和工具层能共用同一套判断。
 */

import { describeFindings, redactSensitive, scanSensitive } from './sensitive.js'
import { jaccard, trigramSet } from './store.js'
import { normalizeText } from './text.js'
import { truncate } from './text.js'

/** 近似重复的判定门槛（低于写入去重阈值 0.9，用来找"像但没被合并"的条目）。 */
export const DUPLICATE_THRESHOLD = 0.6
/** 参与两两比较的最大条数，超过就只比最近的一批（避免 O(n²) 拖死手机）。 */
export const PAIR_SCAN_LIMIT = 400

/**
 * @param {{rows:Array<object>, now?:number, duplicateThreshold?:number, scanLimit?:number}} input
 */
export function buildHealthReport({ rows, now = Date.now(), duplicateThreshold = DUPLICATE_THRESHOLD, scanLimit = PAIR_SCAN_LIMIT }) {
  const list = Array.isArray(rows) ? rows : []
  const expired = []
  const muted = []
  const dueReview = []
  const lowConfidence = []
  const untagged = []
  const sensitive = []

  for (const row of list) {
    const content = String(row.content ?? '')
    if (row.expiresAt !== null && row.expiresAt !== undefined && row.expiresAt <= now) expired.push(row.id)
    if (row.muted === true) muted.push(row.id)
    if (row.reviewAt !== null && row.reviewAt !== undefined && row.reviewAt <= now) dueReview.push(row.id)
    if ((row.confidence ?? 3) <= 2) lowConfidence.push(row.id)
    if (!Array.isArray(row.tags) || row.tags.length === 0) untagged.push(row.id)
    const scan = scanSensitive(content)
    if (!scan.clean) {
      sensitive.push({
        id: row.id,
        blocking: scan.blocking,
        findings: describeFindings(scan),
        // 摘要必须先脱敏再截断：否则健康报告本身就成了泄密口
        preview: truncate(redactSensitive(content).replace(/\s+/gu, ' '), 60),
      })
    }
  }

  // 近似重复：只比最近的一批，按更新时间降序
  const recent = [...list].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)).slice(0, scanLimit)
  const grams = new Map(recent.map((row) => [row.id, trigramSet(normalizeText(String(row.content ?? '')))]))
  const duplicates = []
  for (let i = 0; i < recent.length; i += 1) {
    for (let k = i + 1; k < recent.length; k += 1) {
      const left = recent[i]
      const right = recent[k]
      const similarity = jaccard(grams.get(left.id), grams.get(right.id))
      if (similarity < duplicateThreshold) continue
      duplicates.push({
        a: left.id,
        b: right.id,
        similarity: Math.round(similarity * 1000) / 1000,
        hint: truncate(String(left.content ?? '').replace(/\s+/gu, ' '), 40),
      })
    }
  }
  duplicates.sort((a, b) => b.similarity - a.similarity)

  const issues = expired.length + muted.length + dueReview.length + lowConfidence.length + untagged.length + sensitive.length + duplicates.length
  return {
    scanned: list.length,
    pairScanned: recent.length,
    duplicateThreshold,
    expired,
    muted,
    dueReview,
    lowConfidence,
    untagged,
    sensitive,
    duplicates: duplicates.slice(0, 20),
    issues,
    healthy: issues === 0,
  }
}

/** 一行摘要，用于工具渲染。 */
export function summarizeHealth(report) {
  if (report.healthy) return `检查了 ${report.scanned} 条记忆，没发现问题。`
  const parts = []
  if (report.sensitive.length > 0) parts.push(`含疑似敏感信息 ${report.sensitive.length} 条`)
  if (report.duplicates.length > 0) parts.push(`近似重复/冲突 ${report.duplicates.length} 对`)
  if (report.dueReview.length > 0) parts.push(`待复核 ${report.dueReview.length} 条`)
  if (report.expired.length > 0) parts.push(`已过期 ${report.expired.length} 条`)
  if (report.muted.length > 0) parts.push(`静音 ${report.muted.length} 条`)
  if (report.lowConfidence.length > 0) parts.push(`低置信 ${report.lowConfidence.length} 条`)
  if (report.untagged.length > 0) parts.push(`无标签 ${report.untagged.length} 条`)
  return `检查了 ${report.scanned} 条记忆：${parts.join('、')}。`
}
