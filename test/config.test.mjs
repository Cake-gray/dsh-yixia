import test from 'node:test'
import assert from 'node:assert/strict'
import { Config, MODE_PROFILES, effectiveConfig, liveConfig, MODES, MODE_LABELS } from '../lib/config.js'
import { apply } from '../lib/index.js'

function harness(config = {}) {
  const sections = []
  const ctx = {
    logger: { warn() {}, debug() {} },
    tools: { register() { return () => {} } },
    effect(fn) { const dispose = fn(); return typeof dispose === 'function' ? dispose : () => {} },
    on() { return () => {} },
    inject(_deps, callback) { callback(ctx); return { dispose() {} } },
    get() { return undefined },
    systemPrompt: { section(section) { sections.push(section); return () => {} } },
    commands: { register() { return () => {} } },
  }
  apply(ctx, config)
  return sections[0]
}

const val = (field) => (field !== null && typeof field === 'object' && typeof field.get === 'function' ? field.get() : field)

test('Config 共 52 个字段，默认日常 + 低可信', () => {
  const parsed = Config({})
  assert.equal(Object.keys(parsed).length, 52)
  assert.equal(val(parsed.mode), 'daily')
  assert.equal(val(parsed.trustLevel), 'low')
  assert.equal(val(parsed.recallTrigger), 'auto')
  assert.equal(val(parsed.dailyLibraryLimit), 50)
  assert.equal(val(parsed.productionLibraryLimit), 50)
  assert.equal(val(parsed.dailyEncryptionLayers), 2)
  assert.equal(val(parsed.productionEncryptionLayers), 10)
  assert.equal(val(parsed.recallSessionBudget), 6000)
  assert.equal(val(parsed.recallMinMatchedTerms), 2)
  assert.ok(val(parsed.recallExcludeTags).includes('版本'))
})

test('模式推荐值：日常往事线索召回、生产默认不自动召回', () => {
  const daily = liveConfig(Config({}), { dshHome: '/tmp' })
  const production = liveConfig(Config({ mode: 'production' }), { dshHome: '/tmp' })
  assert.equal(effectiveConfig(daily).trigger, 'past-reference')
  assert.equal(effectiveConfig(production).trigger, 'off')
  assert.equal(effectiveConfig(daily).everyTurn, true)
  assert.equal(effectiveConfig(production).everyTurn, false)
  assert.equal(effectiveConfig(daily).limit, 6)
  assert.equal(effectiveConfig(production).limit, 3)
  assert.ok(!effectiveConfig(production).kinds.includes('event'))
  assert.equal(effectiveConfig(production).saveImportance, 4)
})

test('手动覆盖优先', () => {
  const cfg = liveConfig(Config({
    mode: 'production',
    recallTrigger: 'always',
    trustLevel: 'normal',
    recallLimit: 9,
    recallMinScore: 0.05,
    recallMaxChars: 5200,
    includeKinds: ['event', 'todo'],
    minImportance: 5,
    saveImportance: 2,
    recallRepeatWindow: 3,
    recallSessionBudget: 1234,
    recallMinMatchedTerms: 3,
    dailyLibraryLimit: 8,
  }), { dshHome: '/tmp' })
  const e = effectiveConfig(cfg)
  assert.equal(e.trigger, 'always')
  assert.equal(e.trustLevel, 'normal')
  assert.equal(e.limit, 9)
  assert.equal(e.minScore, 0.05)
  assert.equal(e.maxChars, 5200)
  assert.deepEqual(e.kinds, ['event', 'todo'])
  assert.equal(e.minImportance, 5)
  assert.equal(e.saveImportance, 2)
  assert.equal(e.repeatWindow, 3)
  assert.equal(e.excludeTags.includes('版本'), true)
  assert.equal(cfg.recallSessionBudget, 1234)
  assert.equal(cfg.recallMinMatchedTerms, 3)
  assert.equal(cfg.dailyLibraryLimit, 8)
})

test('系统提示词包含低可信规则与模式/库隔离', () => {
  const daily = harness({ mode: 'daily' })
  assert.ok(daily.text().includes('日常模式'))
  assert.ok(daily.text().includes('低可信') || daily.text().includes('旧记录'))
  assert.ok(daily.text().includes('不要用记忆纠正用户'))
  assert.ok(daily.text().includes('生产库'))
  const production = harness({ mode: 'production' })
  assert.ok(production.text().includes('生产模式'))
  assert.ok(production.text().includes('少而准'))
  const normal = harness({ trustLevel: 'normal' })
  assert.ok(!normal.text().includes('不要用记忆纠正用户'))
})

test('模式常量与标签', () => {
  assert.deepEqual(MODES, ['daily', 'production'])
  assert.equal(MODE_LABELS.production, '生产模式')
  assert.equal(MODE_PROFILES.daily.recallTrigger, 'past-reference')
  assert.equal(MODE_PROFILES.production.recallTrigger, 'off')
})
