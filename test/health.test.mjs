import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { apply } from '../lib/index.js'
import { buildHealthReport, summarizeHealth } from '../lib/health.js'

const DAY = 86_400_000
const now = Date.parse('2026-11-28T00:00:00Z')

const row = (id, content, extra = {}) => ({
  id,
  content,
  tags: ['测试'],
  importance: 3,
  confidence: 3,
  muted: false,
  pinned: false,
  expiresAt: null,
  reviewAt: null,
  updatedAt: now,
  ...extra,
})

test('健康报告：干净库判定为 healthy', () => {
  const report = buildHealthReport({ rows: [row(1, '用户喜欢周五晚上吃火锅'), row(2, '用户在学日语')], now })
  assert.equal(report.healthy, true)
  assert.equal(report.issues, 0)
  assert.match(summarizeHealth(report), /没发现问题/)
})

test('健康报告：过期/静音/待复核/低置信/无标签逐项归类', () => {
  const report = buildHealthReport({
    rows: [
      row(1, '一条过期记忆', { expiresAt: now - DAY }),
      row(2, '一条静音记忆', { muted: true }),
      row(3, '一条待复核记忆', { reviewAt: now - DAY }),
      row(4, '一条低置信记忆', { confidence: 1 }),
      row(5, '一条没有标签的记忆', { tags: [] }),
    ],
    now,
  })
  assert.deepEqual(report.expired, [1])
  assert.deepEqual(report.muted, [2])
  assert.deepEqual(report.dueReview, [3])
  assert.deepEqual(report.lowConfidence, [4])
  assert.deepEqual(report.untagged, [5])
  assert.equal(report.healthy, false)
  assert.equal(report.issues, 5)
})

test('健康报告：正文含密码会被单独列出（不含原值）', () => {
  const secret = 'correct-horse-9'
  const report = buildHealthReport({ rows: [row(7, `某个账号密码是${secret}`)], now })
  assert.equal(report.sensitive.length, 1)
  assert.equal(report.sensitive[0].id, 7)
  assert.equal(report.sensitive[0].blocking, true)
  assert.equal(JSON.stringify(report).includes(secret), false, '报告里不能出现原值')
})

test('健康报告：近似重复能被找出来并给出相似度', () => {
  const report = buildHealthReport({
    rows: [
      row(1, '用户喜欢周五晚上吃火锅，偏好微辣'),
      row(2, '用户喜欢周五晚上吃火锅，偏好微辣锅底'),
      row(3, '用户住在示例城，公司在示例区'),
    ],
    now,
  })
  assert.equal(report.duplicates.length, 1)
  assert.deepEqual([report.duplicates[0].a, report.duplicates[0].b], [1, 2])
  assert.ok(report.duplicates[0].similarity >= 0.6)
})

test('健康报告：门槛调高后近似重复消失', () => {
  const rows = [row(1, '用户喜欢周五晚上吃火锅，偏好微辣'), row(2, '用户喜欢周五晚上吃火锅，偏好微辣锅底')]
  assert.equal(buildHealthReport({ rows, now, duplicateThreshold: 0.6 }).duplicates.length, 1)
  assert.equal(buildHealthReport({ rows, now, duplicateThreshold: 0.99 }).duplicates.length, 0)
})

/* ---------------- 工具层集成 ---------------- */
const root = mkdtempSync(join(process.env.HOME ?? '.', '.dsh-yixia-health-'))
const originalHome = process.env.DSH_HOME
let revision = 0

function harness() {
  revision += 1
  const home = join(root, `home-${revision}`)
  process.env.DSH_HOME = home
  const tools = new Map()
  const ctx = {
    logger: { warn() {}, debug() {}, info() {} },
    tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
    effect(fn) { const dispose = fn(); return typeof dispose === 'function' ? dispose : () => {} },
    on() { return () => {} },
    inject(_deps, callback) { callback(ctx); return { dispose() {} } },
    get() { return undefined },
    systemPrompt: { section() { return () => {} } },
    commands: { register() { return () => {} } },
  }
  apply(ctx, { storePath: join(home, 'memory.sqlite'), keyPath: join(home, 'memory.key') })
  return { tools }
}

const exec = () => ({ signal: new AbortController().signal })

test.after(() => {
  rmSync(root, { recursive: true, force: true })
  if (originalHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = originalHome
})

test('memory_health 工具：能跑通、输出符合 schema、能发现重复', async () => {
  const h = harness()
  const save = h.tools.get('memory_save')
  const health = h.tools.get('memory_health')
  await save.execute({ content: '用户喜欢周五晚上吃火锅，偏好微辣', kind: 'preference' }, exec())
  await save.execute({ content: '用户喜欢周五晚上吃火锅，偏好微辣锅底', kind: 'preference' }, exec())
  const report = await health.execute({}, exec())
  assert.equal(report.scanned, 2)
  assert.equal(Array.isArray(report.duplicates), true)
  assert.deepEqual(validateJsonSchemaValue(health.output.schema, report, ''), [])
  assert.match(health.output.render({}, report)[0].text, /检查了 2 条记忆/)
})
