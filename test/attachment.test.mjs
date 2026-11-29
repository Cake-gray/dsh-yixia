import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { apply } from '../lib/index.js'

const root = mkdtempSync(join(process.env.HOME ?? '.', '.dsh-yixia-attach-test-'))
const originalHome = process.env.DSH_HOME
test.after(() => {
  rmSync(root, { recursive: true, force: true })
  if (originalHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = originalHome
})

function harness() {
  process.env.DSH_HOME = join(root, 'home')
  const tools = new Map()
  const ctx = {
    logger: { warn() {}, debug() {} },
    tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
    effect(fn) { const dispose = fn(); return typeof dispose === 'function' ? dispose : () => {} },
    on() { return () => {} },
    inject(_deps, cb) { cb(ctx); return { dispose() {} } },
    get() { return undefined },
    systemPrompt: { section() { return () => {} } },
    commands: { register() { return () => {} } },
  }
  apply(ctx, { storePath: join(root, 'home', 'memory.sqlite'), keyPath: join(root, 'home', 'memory.key'), semanticSearch: 'off' })
  return tools
}

const exec = () => ({ signal: new AbortController().signal })

test('记忆带文件/图片：保存、检索出附件、取回本地', async () => {
  const tools = harness()
  const image = join(root, 'photo.png')
  const bytes = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
  writeFileSync(image, bytes)
  const saved = await tools.get('memory_save').execute({ content: '这张图片是测试用的', attachments: [{ path: image }] }, exec())
  assert.deepEqual(validateJsonSchemaValue(tools.get('memory_save').output.schema, saved, ''), [])
  assert.equal(saved.attachments.length, 1)
  assert.equal(saved.attachments[0].mime, 'image/png')
  const found = await tools.get('memory_search').execute({ query: '图片', minScore: 0 }, exec())
  assert.deepEqual(validateJsonSchemaValue(tools.get('memory_search').output.schema, found, ''), [])
  assert.equal(found.matches[0].attachments.length, 1)
  const attId = found.matches[0].attachments[0].id
  const out = await tools.get('memory_attachment').execute({ id: attId }, exec())
  assert.deepEqual(validateJsonSchemaValue(tools.get('memory_attachment').output.schema, out, ''), [])
  assert.ok(existsSync(out.path))
  assert.deepEqual(readFileSync(out.path), bytes)
  await tools.get('memory_forget').execute({ ids: [saved.id] }, exec())
  await assert.rejects(() => tools.get('memory_attachment').execute({ id: attId }, exec()), /不存在/)
})

test('附件超过单文件上限会被拒绝', async () => {
  const tools = harness()
  const file = join(root, 'big.bin')
  writeFileSync(file, Buffer.alloc(11_000_000))
  await assert.rejects(() => tools.get('memory_save').execute({ content: '大文件', attachments: [{ path: file }] }, exec()), /上限/)
})
