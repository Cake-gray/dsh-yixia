/**
 * 库解析与 AI 授权（纯函数，依赖 store 的公开方法）。
 *
 * 严格分离：
 *  - 日常模式只能使用“日常库”，生产模式只能使用“生产库”；
 *  - AI 只能访问 ai_enabled=true 且（allowedLibraries 为空或名字在名单里）的当前模式库；
 *  - 保存默认写入当前模式的默认库；
 *  - 人类命令（/memory）不受此限制，可以查看/导出所有库。
 */

/** 所有 AI 可用库（不限模式）。 */
export function allowedLibraries(store, cfg) {
  return store.allowedLibraries(cfg.allowedLibraries)
}

/** 当前模式下 AI 可用的库。 */
export function modeLibraries(store, cfg) {
  return allowedLibraries(store, cfg).filter((library) => library.mode === cfg.mode)
}

/** 当前模式 AI 可用库的 id。 */
export function modeLibraryIds(store, cfg) {
  return modeLibraries(store, cfg).map((library) => library.id)
}

/** 解析并校验一个当前模式、AI 可用的库。 */
export function requireLibrary(store, cfg, ref) {
  const library = store.getLibrary(ref)
  if (library === null) throw new Error(`库不存在：${ref}`)
  if (library.mode !== cfg.mode) {
    throw new Error(`库“${library.name}”属于${library.mode === 'production' ? '生产' : '日常'}模式，当前是${cfg.mode === 'production' ? '生产' : '日常'}模式，不能跨模式使用`)
  }
  if (!library.aiEnabled) throw new Error(`库“${library.name}”已关闭 AI 访问（memory_library 里可改 aiEnabled）`)
  if (!allowedLibraries(store, cfg).some((item) => item.id === library.id)) {
    throw new Error(`库“${library.name}”不在 allowedLibraries 名单里，AI 不能使用`)
  }
  return library
}

/** 保存目标库：显式指定 > 当前模式默认库 > 当前模式第一个 AI 可用库。 */
export function resolveSaveLibrary(store, cfg, ref) {
  if (ref !== undefined && ref !== null && String(ref).trim() !== '') return requireLibrary(store, cfg, ref)
  const libraries = modeLibraries(store, cfg)
  const wanted = cfg.mode === 'production' ? cfg.defaultProductionLibrary : cfg.defaultDailyLibrary
  const named = libraries.find((library) => library.name === wanted)
  if (named !== undefined) return named
  if (libraries.length > 0) return libraries[0]
  throw new Error(`当前${cfg.mode === 'production' ? '生产' : '日常'}模式没有 AI 可用的库：请先创建/开启一个库`)
}

/** 检索范围：默认当前模式所有 AI 可用库；显式库必须是当前模式且 AI 可用。 */
export function resolveSearchLibraries(store, cfg, ref) {
  if (ref === undefined || ref === null || ref === '' || ref === 'all') return modeLibraries(store, cfg)
  return [requireLibrary(store, cfg, ref)]
}
