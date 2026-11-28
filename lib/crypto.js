/**
 * 分层加密与「灰文」编码（纯 node:crypto，无第三方依赖）。
 *
 * 设计目标：
 *  - 生产模式默认 10 层 AES-256-GCM，可配置 6-16 层；日常默认 2 层（1-4 层）。
 *  - 主密钥保存在单独的 key 文件（0600），不写进数据库；换机时 DB + key 一起搬。
 *  - 每一层使用 HKDF 从主密钥派生的独立 32 字节密钥，随机 12 字节 IV，GCM 认证。
 *  - 信封头记录层数，升级/改配置后旧数据仍能解密（层数在信封里）。
 *  - 「灰文」是外层字符映射（64 个千字文字符 → base64url），用于导出/搬运；
 *    它是编码而非额外密码学强度，真正的保密来自 AES-GCM 多层加密。
 */

import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/** 存储信封前缀（版本 2）。 */
export const SEAL_MAGIC = 'dsm2:'
/** 灰文前缀。 */
export const HUIWEN_PREFIX = '灰文:'
/** 支持的最大层数。 */
export const MAX_LAYERS = 16

const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
/** 64 个互不重复的千字文字符，作为「灰文」字母表。 */
export const HUIWEN_ALPHABET = '天地玄黄宇宙洪荒日月盈昃辰宿列张寒来暑往秋收冬藏闰余成岁律吕调阳云腾致雨露结为霜金生丽水玉出昆冈剑号巨阙珠称夜光果珍李柰菜重芥姜'

const B64_TO_HUIWEN = new Map([...B64URL].map((char, index) => [char, HUIWEN_ALPHABET[index]]))
const HUIWEN_TO_B64 = new Map([...HUIWEN_ALPHABET].map((char, index) => [char, B64URL[index]]))

/** key 文件结构。 */
const KEY_VERSION = 1

/**
 * 读取或创建主密钥文件。
 * @param {string} path key 文件绝对路径
 * @param {{create?:boolean}} [options] create=false 时缺失直接报错，不在读路径生成 key
 * @returns {Buffer} 32 字节主密钥
 */
export function loadOrCreateKey(path, options = {}) {
  const create = options.create !== false
  if (existsSync(path)) {
    let parsed
    try {
      parsed = JSON.parse(readFileSync(path, 'utf8'))
    } catch (error) {
      throw new Error(`key 文件不是合法 JSON：${path}（${error instanceof Error ? error.message : String(error)}）`)
    }
    if (parsed?.version !== KEY_VERSION || typeof parsed.key !== 'string') throw new Error(`key 文件格式不支持：${path}`)
    const key = Buffer.from(parsed.key, 'base64')
    if (key.length !== 32) throw new Error(`key 文件长度错误（需要 32 字节）：${path}`)
    try { chmodSync(path, 0o600) } catch { /* 只读文件系统上忽略 */ }
    return key
  }
  if (!create) throw new Error(`key 文件不存在：${path}（读路径不会自动创建 key）`)
  mkdirSync(dirname(path), { recursive: true })
  const key = randomBytes(32)
  const payload = JSON.stringify({ version: KEY_VERSION, createdAt: new Date().toISOString(), key: key.toString('base64') }, null, 2) + '\n'
  try {
    writeFileSync(path, payload, { mode: 0o600, flag: 'wx' })
  } catch (error) {
    if (error && error.code === 'EEXIST') return loadOrCreateKey(path, { create: true })
    throw error
  }
  try { chmodSync(path, 0o600) } catch { /* Windows 只读位/只读介质：忽略 */ }
  return key
}

/** 主密钥指纹（只用于展示/清单，不泄露密钥）。 */
export function keyId(master) {
  return createHash('sha256').update(master).digest('hex').slice(0, 12)
}

/** 派生第 index 层密钥。 */
function layerKey(master, index) {
  return Buffer.from(hkdfSync('sha256', master, Buffer.from('dsh-memory/keyfile/v2'), Buffer.from(`layer:${index}`), 32))
}

/** 校验层数。 */
function ensureLayers(layers) {
  if (!Number.isInteger(layers) || layers < 1 || layers > MAX_LAYERS) throw new Error(`加密层数必须是 1-${MAX_LAYERS} 的整数`)
  return layers
}

/**
 * 分层加密一段 UTF-8 文本。
 * @param {string} plaintext
 * @param {Buffer} master 32 字节主密钥
 * @param {number} layers 1-16
 * @returns {string} `dsm2:` + base64url 信封
 */
export function seal(plaintext, master, layers) {
  const count = ensureLayers(layers)
  if (!Buffer.isBuffer(master) || master.length !== 32) throw new Error('主密钥必须是 32 字节 Buffer')
  let buffer = Buffer.from(String(plaintext), 'utf8')
  for (let index = 0; index < count; index += 1) {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', layerKey(master, index), iv)
    const ciphertext = Buffer.concat([cipher.update(buffer), cipher.final()])
    const tag = cipher.getAuthTag()
    buffer = Buffer.concat([iv, tag, ciphertext])
  }
  const head = Buffer.from([1, count])
  return SEAL_MAGIC + Buffer.concat([head, buffer]).toString('base64url')
}

/**
 * 解开分层信封。
 * @param {string} envelope `dsm2:` 开头
 * @param {Buffer} master
 * @returns {string} 明文
 */
export function open(envelope, master) {
  const text = String(envelope)
  if (!text.startsWith(SEAL_MAGIC)) throw new Error('不是 dsm2 加密信封')
  if (!Buffer.isBuffer(master) || master.length !== 32) throw new Error('主密钥必须是 32 字节 Buffer')
  let body
  try {
    body = Buffer.from(text.slice(SEAL_MAGIC.length), 'base64url')
  } catch {
    throw new Error('加密信封的 base64url 损坏')
  }
  if (body.length < 2) throw new Error('加密信封太短')
  const version = body[0]
  const layers = body[1]
  if (version !== 1) throw new Error(`不支持的加密信封版本：${version}`)
  if (!Number.isInteger(layers) || layers < 1 || layers > MAX_LAYERS) throw new Error(`加密层数非法：${layers}`)
  let buffer = body.subarray(2)
  for (let index = layers - 1; index >= 0; index -= 1) {
    if (buffer.length < 12 + 16) throw new Error('加密信封被截断')
    const iv = buffer.subarray(0, 12)
    const tag = buffer.subarray(12, 28)
    const ciphertext = buffer.subarray(28)
    const decipher = createDecipheriv('aes-256-gcm', layerKey(master, index), iv)
    decipher.setAuthTag(tag)
    try {
      buffer = Buffer.concat([decipher.update(ciphertext), decipher.final()])
    } catch {
      throw new Error('解密失败：主密钥不匹配或数据损坏')
    }
  }
  return buffer.toString('utf8')
}

/** 是否为 dsm2 信封。 */
export function isSealed(text) {
  return typeof text === 'string' && text.startsWith(SEAL_MAGIC)
}

/** 读取信封里的层数（不解密）。 */
export function layerCount(envelope) {
  const text = String(envelope)
  if (!text.startsWith(SEAL_MAGIC)) return 0
  try {
    const body = Buffer.from(text.slice(SEAL_MAGIC.length), 'base64url')
    return body.length >= 2 && body[0] === 1 ? body[1] : 0
  } catch {
    return 0
  }
}

/**
 * 把 dsm2 信封转成「灰文」：base64url 字符 → 64 个千字文字符。
 * @param {string} envelope
 * @returns {string} `灰文:` 开头
 */
export function toHuiwen(envelope) {
  const text = String(envelope)
  if (!text.startsWith(SEAL_MAGIC)) throw new Error('灰文只能从 dsm2 信封转换')
  const body = text.slice(SEAL_MAGIC.length)
  let out = ''
  for (const char of body) out += B64_TO_HUIWEN.get(char) ?? char
  return HUIWEN_PREFIX + out
}

/**
 * 「灰文」转回 dsm2 信封。会忽略空白与换行。
 * @param {string} text
 * @returns {string}
 */
export function fromHuiwen(text) {
  const raw = String(text).trim()
  if (!raw.startsWith(HUIWEN_PREFIX)) throw new Error('不是灰文（缺少“灰文:”前缀）')
  const body = raw.slice(HUIWEN_PREFIX.length).replace(/\s+/gu, '')
  let out = ''
  for (const char of body) {
    const mapped = HUIWEN_TO_B64.get(char)
    if (mapped === undefined) throw new Error(`灰文里出现未知字符：${char}`)
    out += mapped
  }
  return SEAL_MAGIC + out
}
