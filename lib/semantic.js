/**
 * 真语义检索：本地 BGE-small-zh-v1.5（24M 参数的预训练中文句子编码器），
 * 通过 vendored transformers.js + onnxruntime-web(WASM) 运行，不联网、无原生依赖。
 *
 * 这不是哈希 n-gram：模型是预训练过的中文编码器；本插件只做编码/索引/混合排序。
 * 安装包包含 23MB int8 ONNX 模型；首次检索会编码文档建内存索引，之后走缓存。
 */
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const MODEL_DIR = join(HERE, 'models')
const MODEL_NAME = 'bge-small-zh-v1.5'
const VENDOR = join(HERE, '..', 'vendor', 'node_modules')
export const SEMANTIC_MODEL = join(MODEL_DIR, MODEL_NAME)

let extractorPromise = null
let extractor = null
let loadError = null

function configure(env) {
  env.allowRemoteModels = false
  env.allowLocalModels = true
  env.localModelPath = `${MODEL_DIR}/`
  env.useBrowserCache = false
  env.useFSCache = false
  const wasm = env.backends?.onnx?.wasm
  if (wasm) {
    wasm.numThreads = 1
    wasm.simd = true
    wasm.wasmPaths = join(VENDOR, 'onnxruntime-web', 'dist') + '/'
  }
}

export async function loadSemantic() {
  if (extractor !== null) return extractor
  if (loadError !== null) return null
  if (extractorPromise === null) {
    extractorPromise = (async () => {
      try {
        if (!existsSync(join(SEMANTIC_MODEL, 'onnx', 'model_quantized.onnx'))) throw new Error('语义模型文件缺失')
        globalThis.self = globalThis
        const { pipeline, env } = await import(join(VENDOR, '@xenova/transformers', 'src', 'transformers.js'))
        configure(env)
        extractor = await pipeline('feature-extraction', MODEL_NAME, { quantized: true })
        return extractor
      } catch (error) {
        loadError = error instanceof Error ? error.message : String(error)
        extractor = null
        return null
      }
    })()
  }
  return extractorPromise
}

export class SemanticIndex {
  constructor(pipe) {
    this.pipe = pipe
    this.docs = new Map()
    this.busy = false
  }

  async embed(texts) {
    const list = Array.isArray(texts) ? texts.filter((text) => String(text ?? '').trim() !== '') : [String(texts ?? '')]
    if (list.length === 0) return []
    const output = await this.pipe(list, { pooling: 'mean', normalize: true })
    const dim = output.dims[1]
    const vectors = []
    for (let i = 0; i < list.length; i += 1) {
      const vector = new Float32Array(dim)
      for (let d = 0; d < dim; d += 1) vector[d] = output.data[i * dim + d]
      vectors.push(vector)
    }
    return vectors
  }

  async queryVector(query) {
    const [vector] = await this.embed([query])
    return vector ?? null
  }

  async ensureDocs(rows) {
    const missing = []
    let chars = 0
    for (const row of rows) {
      const key = `${row.id}|${row.updatedAt ?? 0}`
      if (!this.docs.has(key)) { missing.push(row); chars += String(row.content ?? '').length }
    }
    if (missing.length === 0) return
    const prepared = missing.map((row) => ({ key: `${row.id}|${row.updatedAt ?? 0}`, text: String(row.content ?? '') }))
    for (let i = 0; i < prepared.length; i += 8) {
      if (this.busy) { await new Promise((resolve) => setTimeout(resolve, 10)) }
      this.busy = true
      try {
        const vectors = await this.embed(prepared.slice(i, i + 8).map((item) => item.text))
        for (let j = 0; j < vectors.length; j += 1) this.docs.set(prepared[i + j].key, vectors[j])
      } finally {
        this.busy = false
      }
    }
  }

  async scores(query, rows) {
    const out = new Map()
    if (!Array.isArray(rows) || rows.length === 0) return out
    const q = await this.queryVector(query)
    if (q === null) return out
    await this.ensureDocs(rows)
    for (const row of rows) {
      const vector = this.docs.get(`${row.id}|${row.updatedAt ?? 0}`)
      if (vector === undefined) continue
      let dot = 0
      for (let i = 0; i < q.length; i += 1) dot += q[i] * vector[i]
      out.set(row.id, Math.max(0, Math.min(1, (dot + 1) / 2)))
    }
    return out
  }

  clear() {
    this.docs.clear()
  }
}

let indexPromise = null
export async function getSemanticIndex() {
  if (indexPromise !== null) return indexPromise
  indexPromise = (async () => {
    const pipe = await loadSemantic()
    return pipe === null ? null : new SemanticIndex(pipe)
  })()
  return indexPromise
}

export function semanticError() {
  return loadError
}
