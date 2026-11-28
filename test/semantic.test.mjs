import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { aliasTerms } from '../lib/text.js'
import { scoreRows } from '../lib/search.js'
import { getSemanticIndex, semanticError } from '../lib/semantic.js'

test('语义别名：机器/上下班/毛孩子/敲键盘', () => {
  assert.ok(aliasTerms('家里那台机器什么规格').includes('机箱'))
  assert.ok(aliasTerms('上下班怎么走').includes('通勤'))
  assert.ok(aliasTerms('毛孩子叫啥名').includes('宠物'))
  assert.ok(aliasTerms('平时几点开始敲键盘').includes('写代码'))
  assert.ok(aliasTerms('打游戏那块屏多大').includes('显示器'))
})

test('混合打分：零词交集也能被语义分捞出来', () => {
  const rows = [
    { id: 1, content: '火锅', contentNorm: '火锅', tagNorm: '', importance: 3, confidence: 3, updatedAt: 1, tags: [] },
    { id: 2, content: '电脑', contentNorm: '电脑', tagNorm: '', importance: 3, confidence: 3, updatedAt: 1, tags: [] },
  ]
  const result = scoreRows(rows, '热', { minScore: 0, semanticScores: new Map([[1, 0.9], [2, 0.1]]), semanticWeight: 0.65 })
  assert.equal(result[0].id, 1)
  assert.ok(result[0].semanticScore > 0.5)
})

test('本地 BGE 语义模型：热的东西 更接近 火锅', async () => {
  const index = await getSemanticIndex()
  if (index === null) {
    console.log('BGE 未加载：', semanticError())
    return
  }
  const scores = await index.scores('热的东西', [
    { id: 1, content: '火锅是热的食物', updatedAt: 1 },
    { id: 2, content: '电脑配置包括处理器和显卡', updatedAt: 1 },
  ])
  assert.ok(scores.get(1) > scores.get(2))
})
