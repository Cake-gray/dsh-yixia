import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { apply } from '../lib/index.js'
import { maskValue, scanSensitive } from '../lib/sensitive.js'

const root = mkdtempSync(join(process.env.HOME ?? '.', '.dsh-yixia-sensitive-'))
const originalHome = process.env.DSH_HOME
let revision = 0

function harness(config = {}) {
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
  apply(ctx, { storePath: join(home, 'memory.sqlite'), keyPath: join(home, 'memory.key'), ...config })
  return { home, tools }
}

const exec = () => ({ signal: new AbortController().signal })

test.after(() => {
  rmSync(root, { recursive: true, force: true })
  if (originalHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = originalHome
})

test('敏感检测：密码/密钥/验证码/证件号被识别为高风险', () => {
  const cases = [
    '某个账号的密码是 correct-horse-9',
    '登录密码：hunter2',
    'api_key = sk-abcdefghijklmnopqrstuvwx12345678',
    'token: ghp_abcdefghijklmnopqrstuvwxyz0123456789',
    '验证码 493021',
    '身份证 999999199003071234',
    '卡号 4111 1111 1111 1111',
    '登录密码：abcd',
  ]
  for (const text of cases) {
    const scan = scanSensitive(text)
    assert.equal(scan.clean, false, `应当命中：${text}`)
    assert.equal(scan.blocking, true, `应当拦截：${text}`)
  }
})

test('敏感检测：正常记忆与闲聊不误伤', () => {
  const cases = [
    '用户偏好用简体中文交流',
    'GitHub 账号是 example-user，仓库是公开的',
    '不要把密码写进去',
    '密码存在 Bitwarden 里',
    '插件路径 /tmp/example/v0.1.1',
    'v0.1.1 的 78 个测试全部通过',
    '用户喜欢周五晚上吃火锅，微辣',
    '口令：用纪念日那天',
  ]
  for (const text of cases) {
    const scan = scanSensitive(text)
    assert.equal(scan.clean, true, `不该命中：${text} → ${JSON.stringify(scan.findings)}`)
  }
})

test('敏感检测：命中结果不含原值', () => {
  const secret = 'correct-horse-9'
  const scan = scanSensitive(`账号密码是${secret}`)
  const serialized = JSON.stringify(scan)
  assert.equal(serialized.includes(secret), false, '命中结果里不能出现原值')
  assert.equal(maskValue(secret), 'c***（长度 15）')
})

test('medium 级只提示不拦截（手机号）', () => {
  const scan = scanSensitive('联系号码 13812345678')
  assert.equal(scan.clean, false)
  assert.equal(scan.blocking, false)
})

test('默认 block：含密码的记忆被拒绝保存，且报错不回显原值', async () => {
  const h = harness()
  const save = h.tools.get('memory_save')
  const secret = 'correct-horse-9'
  await assert.rejects(
    () => save.execute({ content: `某个账号密码是${secret}`, kind: 'fact' }, exec()),
    (error) => {
      assert.match(error.message, /疑似敏感信息/)
      assert.equal(error.message.includes(secret), false, '报错里不能出现原值')
      return true
    },
  )
})

test('warn 模式：照样保存，但返回敏感提示', async () => {
  const h = harness({ sensitiveGuard: 'warn' })
  const save = h.tools.get('memory_save')
  const saved = await save.execute({ content: '账号密码是correct-horse-9', kind: 'fact' }, exec())
  assert.equal(typeof saved.sensitive, 'string')
  assert.ok(saved.sensitive.includes('密码'))
  const rendered = save.output.render({}, saved)[0].text
  assert.ok(rendered.includes('敏感信息提示'))
  assert.deepEqual(validateJsonSchemaValue(save.output.schema, saved, ''), [])
})

test('off 模式：完全跳过检查', async () => {
  const h = harness({ sensitiveGuard: 'off' })
  const save = h.tools.get('memory_save')
  const saved = await save.execute({ content: '账号密码是correct-horse-9', kind: 'fact' }, exec())
  assert.equal(saved.sensitive, '')
})

test('recap 会告知有多少条静音记忆被隐藏', async () => {
  const h = harness()
  const save = h.tools.get('memory_save')
  const recap = h.tools.get('memory_recap')
  await save.execute({ content: '用户喜欢周五晚上吃火锅，微辣', kind: 'preference' }, exec())
  await save.execute({ content: '用户养了一只叫示例猫的猫', kind: 'fact', muted: true }, exec())
  const result = await recap.execute({}, exec())
  assert.equal(result.mutedHidden, 1)
  const rendered = recap.output.render({}, result)[0].text
  assert.ok(rendered.includes('另有 1 条静音'))
})

test('导出：includeContent=false 时不写正文，并标记 redacted', async () => {
  const h = harness()
  const save = h.tools.get('memory_save')
  const exportTool = h.tools.get('memory_export')
  await save.execute({ content: '用户喜欢周五晚上吃火锅，微辣', kind: 'preference' }, exec())
  const out = await exportTool.execute({ format: 'json', includeContent: false }, exec())
  assert.equal(out.plaintext, true)
  const body = readFileSync(out.path, 'utf8')
  assert.equal(body.includes('火锅'), false, '正文不该出现在导出文件里')
  const parsed = JSON.parse(body)
  assert.equal(parsed.redacted, true)
  assert.ok(parsed.notice.includes('明文'))
})

test('导出：render 会提醒 markdown/json 是明文', async () => {
  const h = harness()
  const save = h.tools.get('memory_save')
  const exportTool = h.tools.get('memory_export')
  await save.execute({ content: '用户喜欢周五晚上吃火锅，微辣', kind: 'preference' }, exec())
  const out = await exportTool.execute({ format: 'markdown' }, exec())
  const rendered = exportTool.output.render({}, out)[0].text
  assert.ok(rendered.includes('明文'))
  assert.deepEqual(validateJsonSchemaValue(exportTool.output.schema, out, ''), [])
})
