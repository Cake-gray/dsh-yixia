import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { apply, Config, name, version } from '../lib/index.js'

const root = mkdtempSync(join(process.env.HOME ?? '.', '.dsh-memory-v102-test-'))
const originalHome = process.env.DSH_HOME
let revision = 0

function harness(config = {}, options = {}) {
  revision += 1
  const home = join(root, `home-${revision}`)
  process.env.DSH_HOME = home
  const tools = new Map()
  const handlers = new Map()
  const sections = []
  const commands = []
  const warnings = []
  const ctx = {
    logger: { warn: (message) => warnings.push(String(message)), debug() {}, info() {} },
    tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
    effect(fn) { const dispose = fn(); return typeof dispose === 'function' ? dispose : () => {} },
    on(event, handler) { handlers.set(event, handler); return () => handlers.delete(event) },
    inject(_deps, callback) { callback(ctx); return { dispose() {} } },
    get(found) { if (found === 'settings' && options.settings !== undefined) return options.settings; return undefined },
    systemPrompt: { section(section) { sections.push(section); return () => {} } },
    commands: { register(command) { commands.push(command); return () => {} } },
  }
  apply(ctx, { storePath: join(home, 'memory.sqlite'), keyPath: join(home, 'memory.key'), semanticSearch: 'off', ...config })
  return { home, tools, handlers, sections, commands, warnings }
}

const exec = () => ({ signal: new AbortController().signal })
const agent = (events = [{ type: 'turn/start', data: {} }]) => ({
  session: { seq: events.length, eventAt: (index) => events[index] },
})
const userDecision = (text) => ({ kind: 'continue', messages: [{ role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }] })

test.after(() => {
  rmSync(root, { recursive: true, force: true })
  if (originalHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = originalHome
})

test('插件名、版本与 Config 默认值', () => {
  assert.equal(name, 'dsh-yixia')
  assert.equal(version, '0.1.5-test')
  const parsed = Config({})
  assert.equal(Object.keys(parsed).length, 55)
})

test('注册 10 个工具、系统提示词与命令', () => {
  const h = harness()
  assert.deepEqual([...h.tools.keys()].sort(), ['memory_attachment', 'memory_export', 'memory_forget', 'memory_health', 'memory_library', 'memory_recap', 'memory_save', 'memory_search', 'memory_stats', 'memory_update'])
  assert.equal(h.sections.length, 1)
  assert.ok(h.sections[0].text().includes('低可信'))
  assert.equal(h.commands.length, 1)
})

test('库：默认两库、创建/列表/删除、上限', async () => {
  const h = harness({ dailyLibraryLimit: 2 })
  const library = h.tools.get('memory_library')
  let listing = await library.execute({ action: 'list' }, exec())
  assert.equal(listing.libraries.length, 2)
  assert.ok(listing.libraries.some((item) => item.name === '日常' && item.mode === 'daily'))
  assert.ok(listing.libraries.some((item) => item.name === '生产' && item.mode === 'production'))
  listing = await library.execute({ action: 'create', name: '日记', mode: 'daily' }, exec())
  assert.ok(listing.changed)
  listing = await library.execute({ action: 'create', name: '工作', mode: 'production' }, exec())
  assert.ok(listing.changed)
  await assert.rejects(() => library.execute({ action: 'create', name: '再来一个', mode: 'daily' }, exec()), /上限/)
  listing = await library.execute({ action: 'update', name: '日记', encryptionLayers: 3, aiEnabled: false }, exec())
  assert.equal(listing.changed.encryptionLayers, 3)
  assert.equal(listing.changed.aiEnabled, false)
  await assert.rejects(() => library.execute({ action: 'delete', name: '日记' }, exec()), /confirm/)
  listing = await library.execute({ action: 'delete', name: '日记', confirm: true }, exec())
  assert.equal(listing.libraries.some((item) => item.name === '日记'), false)
})

test('保存→检索→更新→统计→导出→删除（加密库）', async () => {
  const h = harness()
  const save = h.tools.get('memory_save')
  const search = h.tools.get('memory_search')
  const update = h.tools.get('memory_update')
  const stats = h.tools.get('memory_stats')
  const exportTool = h.tools.get('memory_export')
  const forget = h.tools.get('memory_forget')

  const saved = await save.execute({ content: '用户喜欢周五晚上吃火锅，微辣', kind: 'preference', tags: ['饮食'], importance: 4 }, exec())
  assert.equal(saved.duplicate, false)
  assert.equal(saved.library, '日常')
  assert.equal(saved.encrypted, true)
  assert.equal(saved.layers, 2)
  const dbFile = join(h.home, 'memory.sqlite')
  assert.ok(existsSync(join(h.home, 'memory.key')))
  assert.equal(statSync(join(h.home, 'memory.key')).mode & 0o777, 0o600)
  const raw = new DatabaseSync(dbFile, { readOnly: true }).prepare('SELECT content, enc FROM memories WHERE id = ?').get(saved.id)
  assert.equal(raw.enc, 1)
  assert.ok(raw.content.startsWith('dsm2:'))
  assert.ok(!raw.content.includes('火锅'))

  const dup = await save.execute({ content: '用户喜欢周五晚上吃火锅，微辣', importance: 5 }, exec())
  assert.equal(dup.duplicate, true)
  assert.equal(dup.id, saved.id)

  const found = await search.execute({ query: '火锅' }, exec())
  assert.equal(found.count, 1)
  assert.equal(found.matches[0].content, '用户喜欢周五晚上吃火锅，微辣')
  assert.equal(found.matches[0].library, '日常')
  assert.equal(found.matches[0].encrypted, true)
  assert.ok(found.matches[0].score > 0)
  assert.equal(found.libraries.includes('日常'), true)

  const updated = await update.execute({ id: saved.id, importance: 5, tags: ['饮食'] }, exec())
  assert.deepEqual(updated.fields.sort(), ['importance', 'tags'].sort())

  const summary = await stats.execute({}, exec())
  assert.equal(summary.total, 1)
  assert.equal(summary.encrypted, 1)
  assert.equal(summary.currentMode, 'daily')
  assert.ok(summary.byLibrary.some((library) => library.name === '日常' && library.encrypted === 1))

  const json = await exportTool.execute({ format: 'json' }, exec())
  assert.ok(existsSync(json.path))
  assert.ok(readFileSync(json.path, 'utf8').includes('用户喜欢周五晚上吃火锅'))
  const md = await exportTool.execute({ format: 'markdown' }, exec())
  assert.ok(readFileSync(md.path, 'utf8').includes('库：日常'))
  const hui = await exportTool.execute({ format: 'huiwen' }, exec())
  assert.ok(readFileSync(hui.path, 'utf8').includes('灰文:'))

  const removed = await forget.execute({ ids: [saved.id] }, exec())
  assert.equal(removed.removed, 1)
  assert.equal(removed.total, 0)
})

test('严格模式隔离：生产只能用生产库，日常只能日常库', async () => {
  const h = harness({ mode: 'production' })
  const save = h.tools.get('memory_save')
  const saved = await save.execute({ content: '项目决定：用 SQLite', kind: 'decision' }, exec())
  assert.equal(saved.library, '生产')
  assert.equal(saved.mode, 'production')
  assert.equal(saved.layers, 10)
  assert.equal(saved.importance, 4)
  await assert.rejects(() => save.execute({ content: 'x', library: '日常' }, exec()), /跨模式|属于日常/)
  await assert.rejects(() => h.tools.get('memory_search').execute({ query: 'SQLite', mode: 'daily' }, exec()), /只能检索/)
})

test('AI 库白名单：不在 allowedLibraries 的库不能用', async () => {
  const h = harness({ allowedLibraries: ['日常'] })
  const library = h.tools.get('memory_library')
  await library.execute({ action: 'create', name: '私人', mode: 'daily' }, exec())
  await assert.rejects(() => h.tools.get('memory_save').execute({ content: 'x', library: '私人' }, exec()), /名单/)
  await assert.rejects(() => h.tools.get('memory_search').execute({ query: 'x', library: '私人' }, exec()), /名单/)
})

test('记忆可信：低可信标签、往事线索触发、版本标签不自动召回', async () => {
  const h = harness({ recallMinScore: 0.05, recallMinMatchedTerms: 1 })
  const save = h.tools.get('memory_save')
  await save.execute({ content: '用户喜欢周五晚上吃火锅，微辣', kind: 'preference', tags: ['饮食'], importance: 5 }, exec())
  await save.execute({ content: 'v1.0.1 测试版曾经存在', kind: 'fact', tags: ['版本', '发布'], importance: 4 }, exec())
  const call = (decision) => h.handlers.get('agent/pre-step')({ agent: agent(), turn: 1, step: 1, signal: new AbortController().signal }, async () => decision)
  assert.equal((await call(userDecision('今天天气怎么样'))).messages.length, 1)
  const cue = await call(userDecision('你还记得我上次说喜欢吃什么吗'))
  assert.equal(cue.messages.length, 2)
  const text = cue.messages[1].content[0].text
  assert.ok(text.includes('低可信'))
  assert.ok(text.includes('火锅'))
  assert.ok(!text.includes('v1.0.1'))
  const versionAsk = await call(userDecision('你还记得上次说的版本号吗'))
  assert.equal(versionAsk.messages.length, 1)
})

test('会话召回预算：预算过小时不再注入', async () => {
  const h = harness({ recallMinScore: 0.05, recallMinMatchedTerms: 1, recallSessionBudget: 100 })
  await h.tools.get('memory_save').execute({ content: '用户喜欢火锅', kind: 'preference' }, exec())
  const out = await h.handlers.get('agent/pre-step')({ agent: agent(), turn: 1, step: 1, signal: new AbortController().signal }, async () => userDecision('上次说我喜欢什么'))
  assert.equal(out.messages.length, 1)
})

test('生产模式默认不自动召回', async () => {
  const h = harness({ mode: 'production' })
  await h.tools.get('memory_save').execute({ content: '用户喜欢火锅', kind: 'preference' }, exec())
  const out = await h.handlers.get('agent/pre-step')({ agent: agent(), turn: 1, step: 1, signal: new AbortController().signal }, async () => userDecision('你还记得上次说我喜欢什么吗'))
  assert.equal(out.messages.length, 1)
})

test('所有工具输出通过 output.schema', async () => {
  const h = harness()
  const save = h.tools.get('memory_save')
  const saved = await save.execute({ content: '输出校验', kind: 'todo', tags: ['测试'], importance: 2 }, exec())
  const calls = [
    ['memory_save', { content: '第二条' }],
    ['memory_search', { query: '输出' }],
    ['memory_search', {}],
    ['memory_update', { id: saved.id, importance: 3 }],
    ['memory_stats', {}],
    ['memory_export', { format: 'json' }],
    ['memory_library', { action: 'list' }],
    ['memory_library', { action: 'create', name: '校验库' }],
    ['memory_forget', { ids: [saved.id] }],
  ]
  for (const [toolName, args] of calls) {
    const tool = h.tools.get(toolName)
    const value = await tool.execute(args, exec())
    const violations = validateJsonSchemaValue(tool.output.schema, value, '')
    assert.deepEqual(violations, [], `${toolName}: ${JSON.stringify(violations)}`)
  }
})

test('/memory 命令：stats / lib / export / key / mode', async () => {
  const calls = []
  const config = { mode: 'daily' }
  const settings = { async update(namespace, patch) { calls.push({ namespace, patch }); Object.assign(config, patch) } }
  const h = harness(config, { settings })
  await h.tools.get('memory_save').execute({ content: '命令测试记忆' }, exec())
  const command = h.commands[0]
  const run = (rawInput) => command.handler({ rawInput, agent: {}, attachments: [], signal: new AbortController().signal })
  const stats = await run('stats')
  assert.ok(stats.text.includes('当前模式'))
  assert.ok(stats.text.includes('库'))
  const libs = await run('lib list')
  assert.ok(libs.text.includes('日常'))
  const exp = await run('export json')
  assert.ok(exp.text.includes('已导出'))
  const key = await run('key')
  assert.ok(key.text.includes('Key 文件'))
  const mode = await run('mode production')
  assert.equal(mode.kind, 'success')
  assert.equal(calls[0].namespace, 'yixia')
  assert.deepEqual(calls[0].patch, { mode: 'production' })
})

test('迁移 v1 旧库并保留数据', async () => {
  const dir = join(root, 'legacy')
  const file = join(dir, 'memory.sqlite')
  const { mkdirSync } = await import('node:fs')
  mkdirSync(dir, { recursive: true })
  const db = new DatabaseSync(file)
  db.exec(`CREATE TABLE memories (id INTEGER PRIMARY KEY AUTOINCREMENT, content TEXT NOT NULL, norm_hash TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'fact', tags TEXT NOT NULL DEFAULT '[]', importance INTEGER NOT NULL DEFAULT 3, source TEXT NOT NULL DEFAULT 'tool', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, hits INTEGER NOT NULL DEFAULT 0, last_hit_at INTEGER, expires_at INTEGER); PRAGMA user_version = 1;`)
  db.prepare('INSERT INTO memories (content, norm_hash, kind, tags, importance, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('旧记忆：用户喜欢火锅', 'abc', 'preference', '["饮食"]', 4, 'tool', Date.now(), Date.now())
  db.close()
  const h = harness({ storePath: file, keyPath: join(dir, 'memory.key') })
  const stats = await h.tools.get('memory_stats').execute({}, exec())
  assert.equal(stats.schemaVersion, 5)
  assert.equal(stats.total, 1)
  const found = await h.tools.get('memory_search').execute({ query: '火锅' }, exec())
  assert.equal(found.count, 1)
  assert.equal(found.matches[0].library, '日常')
})


test('置顶/置信度/静音/复核与 recap', async () => {
  const h = harness({ recallMinConfidence: 2 })
  const save = h.tools.get('memory_save')
  const search = h.tools.get('memory_search')
  const recap = h.tools.get('memory_recap')
  const stats = h.tools.get('memory_stats')
  const a = await save.execute({ content: '重要约定：先给结论', kind: 'preference', pinned: true, confidence: 5, importance: 3 }, exec())
  assert.equal(a.pinned, true)
  assert.equal(a.confidence, 5)
  const b = await save.execute({ content: '低置信传闻：可能是周二', kind: 'fact', confidence: 1, muted: true, reviewInDays: 7 }, exec())
  assert.equal(b.muted, true)
  assert.ok(b.reviewAt > Date.now())
  assert.equal((await search.execute({ query: '周二' }, exec())).count, 0)
  assert.equal((await search.execute({ query: '周二', includeMuted: true }, exec())).count, 1)
  assert.equal((await search.execute({ query: '结论', minConfidence: 5 }, exec())).count, 1)
  const list = await recap.execute({}, exec())
  assert.equal(list.items[0].id, a.id)
  assert.ok(!list.items.some((item) => item.id === b.id))
  const summary = await stats.execute({}, exec())
  assert.equal(summary.pinned, 1)
  assert.equal(summary.muted, 1)
  assert.ok(summary.dueReview >= 0)
})

test('同义词扩展：火锅可以命中“麻辣”', async () => {
  const h = harness()
  await h.tools.get('memory_save').execute({ content: '用户喜欢火锅', kind: 'preference' }, exec())
  const found = await h.tools.get('memory_search').execute({ query: '麻辣' }, exec())
  assert.equal(found.count, 1)
  assert.ok(found.matches[0].content.includes('火锅'))
})

test('裁剪保护置顶记忆', async () => {
  const h = harness({ maxMemories: 100 })
  const save = h.tools.get('memory_save')
  const store = (await import('../lib/store.js')).MemoryStore
  // 直接操作 store 以验证 prune：使用与 harness 相同的路径
  const db = new store(join(h.home, 'memory.sqlite'), { keyPath: join(h.home, 'memory.key'), encryption: true, layersFor: (mode, override) => override || (mode === 'production' ? 10 : 2), libraryLimit: () => 52, defaultNames: { daily: '日常', production: '生产' } }).open()
  db.save({ content: '置顶旧条目', importance: 1, pinned: true, dedupe: false })
  for (let i = 0; i < 4; i += 1) db.save({ content: '普通条目 ' + i, importance: 1, dedupe: false })
  db.prune(3, 4)
  const rows = db.search({ query: '', includeExpired: true, includeMuted: true }).rows
  assert.ok(rows.some((row) => row.content === '置顶旧条目'))
  db.close()
})


test('当前模式没有 AI 可用库时 stats 仍返回完整字段', async () => {
  const h = harness({ allowedLibraries: ['生产'] })
  const stats = await h.tools.get('memory_stats').execute({}, exec())
  assert.equal(stats.total, 0)
  assert.equal(stats.pinned, 0)
  assert.equal(stats.muted, 0)
  assert.equal(stats.dueReview, 0)
  const tool = h.tools.get('memory_stats')
  assert.deepEqual(validateJsonSchemaValue(tool.output.schema, stats, ''), [])
  await assert.rejects(() => h.tools.get('memory_save').execute({ content: 'x' }, exec()), /没有 AI 可用的库/)
})
