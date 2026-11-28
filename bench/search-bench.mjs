/**
 * 检索性能基准：插入 5000 条记忆，测量冷启动首次检索与热缓存平均检索耗时。
 * 用法：node bench/search-bench.mjs [store.js 路径]
 * 默认使用本包的 lib/store.js；传 v1.0.0 的路径可做前后对比。
 */
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'

const storeModule = process.argv[2] ?? new URL('../lib/store.js', import.meta.url).href
const { MemoryStore } = await import(storeModule)
const dir = mkdtempSync(join(process.env.HOME ?? '.', '.dsh-memory-bench-'))
const store = new MemoryStore(join(dir, 'bench.sqlite')).open()
const words = ['火锅', '周五', '杭州', 'TypeScript', '散步', '插件', '记忆', '用户', '项目', '周末', '手机', '视频', '音乐', '代码', '测试', '文件', '设置', '搜索', '导出', '备份']
const kinds = ['fact', 'preference', 'decision', 'lesson', 'todo', 'event']
const insertStart = Date.now()
for (let index = 0; index < 5000; index += 1) {
  store.save({
    content: `记忆条目 ${index}：${words[index % 20]} 与 ${words[(index * 7) % 20]} 相关，用户可能关心 ${words[(index * 3) % 20]}。`,
    kind: kinds[index % 6],
    tags: [words[index % 20]],
    importance: 1 + (index % 5),
    mode: index % 2 === 0 ? 'daily' : 'production',
    now: Date.now() - index * 3_600_000,
    dedupe: false,
  })
}
const insertMs = Date.now() - insertStart
const queries = ['帮我找一下周五晚上吃火锅的地方', 'TypeScript 项目怎么测试', '用户偏好什么', '记忆', '周末去哪散步', '设置怎么改', '导出备份']
const coldStart = Date.now()
store.search({ query: queries[0], limit: 4, minScore: 0.1, mode: 'daily', modeBoost: 0.2, fuzzy: true })
const coldMs = Date.now() - coldStart
let total = 0
let count = 0
for (let round = 0; round < 5; round += 1) {
  for (const query of queries) {
    const start = Date.now()
    store.search({ query, limit: 4, minScore: 0.1, mode: 'daily', modeBoost: 0.2, fuzzy: true })
    total += Date.now() - start
    count += 1
  }
}
console.log(JSON.stringify({
  store: storeModule,
  insertMs,
  coldMs,
  warmAvgMs: Number((total / count).toFixed(2)),
  queries: count,
  total: store.count(),
  schemaVersion: store.stats().schemaVersion,
}))
store.close()
