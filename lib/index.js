/**
 * 忆匣 dsh-yixia v0.1.1 —— 写入前敏感信息检查、静音可见性、导出明文提示 —— 跨会话长期记忆（多库 + 分层加密）。
 *
 * - 日常模式只使用日常库，生产模式只使用生产库（严格隔离）；
 * - 每个模式最多 50 个库（可调），每个库可单独设加密层数与 AI 访问权限；
 * - 生产库默认 10 层 AES-256-GCM，日常库默认 2 层；主密钥在单独 key 文件；
 * - 9 个模型工具（含库管理、健康检查）、模式化自动召回、token 预算与强信号门槛；
 * - 导出 JSON / Markdown / 灰文，可用 PC 端 memctl 搬运到其他软件。
 *
 * 设计约束：所有注册走 ctx.effect/ctx.on/ctx.inject；不新增会话事件类型；
 * 不 import UI/transport 包；store/crypto 只依赖 node 内置模块，可被 PC 脚本直接使用。
 *
 * @module dsh-yixia
 */

import { Config, liveConfig, resolveDshHome } from './config.js'
import { MemoryStore } from './store.js'
import { createTools } from './tools.js'
import { registerMemoryCommand } from './command.js'
import { guidanceText, maybeRecall } from './recall.js'

export const name = 'dsh-yixia'
/** 版本（与 package.json 同步）。 */
export const version = '0.1.5-test'

/** 只强依赖工具注册表；systemPrompt / commands 可选。 */
export const inject = ['tools']

export { Config }

/**
 * 挂载插件。
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {any} config
 */
export function apply(ctx, config) {
  const dshHome = resolveDshHome(ctx)
  const cfg = liveConfig(config, { dshHome })

  const state = { store: null, signature: null }
  const openStore = () => {
    const signature = `${cfg.storePath}|${cfg.keyPath}|${cfg.encryptionEnabled}`
    if (state.store !== null && state.signature === signature) return state.store
    state.store?.close()
    state.store = new MemoryStore(cfg.storePath, {
      encryption: cfg.encryptionEnabled,
      keyPath: cfg.keyPath,
      layersFor: (mode, override) => cfg.layersFor(mode, override),
      libraryLimit: (mode) => cfg.libraryLimit(mode),
      defaultNames: cfg.defaultNames,
      autoBackupBeforeMigration: cfg.autoBackupBeforeMigration,
      checkIntegrityOnOpen: cfg.checkIntegrityOnOpen,
      backupDir: cfg.backupDirResolved,
      maxAttachments: cfg.maxAttachmentsPerMemory,
      maxAttachmentBytes: cfg.maxAttachmentBytes,
    }).open()
    state.signature = signature
    if (state.store.backupError) ctx.logger?.warn?.(`yixia: 迁移前备份失败：${state.store.backupError}`)
    if (state.store.integrityError) ctx.logger?.warn?.(`yixia: 完整性检查异常：${state.store.integrityError}`)
    if (cfg.autoEncryptLegacy && cfg.encryptionEnabled) {
      try {
        const upgraded = state.store.encryptLegacy()
        if (upgraded > 0) ctx.logger?.info?.(`yixia: 已把 ${upgraded} 条明文记忆加密`)
      } catch (error) {
        ctx.logger?.warn?.(`yixia: 自动加密旧数据失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return state.store
  }

  ctx.effect(() => () => {
    state.store?.close()
    state.store = null
    state.signature = null
  })

  for (const tool of createTools({ getStore: openStore, cfg })) ctx.tools.register(tool)

  ctx.inject(['systemPrompt'], (promptCtx) => {
    promptCtx.systemPrompt.section({
      name: 'plugin:yixia',
      order: 2350,
      text: () => (cfg.enabled && cfg.guidance ? guidanceText(cfg) : ''),
    })
  })

  ctx.inject(['commands'], (commandCtx) => {
    registerMemoryCommand(commandCtx, { getStore: openStore, cfg })
  })

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    return maybeRecall({
      agent: payload?.agent,
      decision,
      signal: payload?.signal,
      cfg,
      getStore: openStore,
      logger: ctx.logger,
    })
  })
}
