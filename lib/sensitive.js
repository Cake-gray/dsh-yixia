/**
 * 敏感信息检测：在写入记忆之前拦住密码、密钥、验证码、证件号等。
 *
 * 设计原则（重要，别把它当安全边界）：
 *  - 这里只有“像不像”的模式判断，没有语义理解，会漏也会误杀。
 *  - 它的作用是挡住“顺手把密码粘进记忆”这类手滑，不是对抗刻意的隐藏。
 *  - 命中时绝不回显原值：只给规则名、长度和掩码，避免秘密又被写进日志或对话。
 *  - 纯函数、无 I/O，可被单元测试直接导入。
 *
 * 严重度约定：high = 默认拒绝写入；medium = 只提示、仍然写入。
 */

/** 命中后用于替换正文的占位符。 */
export const REDACTION_PLACEHOLDER = '[已略去]'

/** 掩码：只暴露首字符和长度，绝不回显原值。 */
export function maskValue(value) {
  const text = String(value ?? '')
  if (text === '') return '空'
  return `${text.slice(0, 1)}***（长度 ${text.length}）`
}

/**
 * 固定模式规则：命中的是“本身就是密钥形态”的串，误杀率低。
 * @type {Array<{id:string,label:string,severity:'high'|'medium',regex:RegExp}>}
 */
const PATTERN_RULES = [
  { id: 'private-key', label: '私钥块（PRIVATE KEY）', severity: 'high', regex: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/gu },
  { id: 'aws-key', label: 'AWS 访问密钥 ID', severity: 'high', regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { id: 'github-token', label: 'GitHub 令牌', severity: 'high', regex: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{20,})/g },
  { id: 'slack-token', label: 'Slack 令牌', severity: 'high', regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}/g },
  { id: 'openai-key', label: 'sk- 开头的 API Key', severity: 'high', regex: /\bsk-[A-Za-z0-9_-]{20,}/g },
  { id: 'jwt', label: 'JWT 令牌', severity: 'high', regex: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  { id: 'bearer', label: 'Bearer 令牌', severity: 'high', regex: /\bBearer\s+[A-Za-z0-9._~+/-]{16,}/giu },
  { id: 'url-credentials', label: 'URL 里内嵌的账号密码', severity: 'high', regex: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]{1,64}:[^\s@/]{1,64}@/giu },
  { id: 'id-card-cn', label: '中国大陆身份证号', severity: 'high', regex: /(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/gu },
  { id: 'phone-cn', label: '中国大陆手机号', severity: 'medium', regex: /(?<!\d)1[3-9]\d{9}(?!\d)/gu },
]

/** 凭据类关键词（大小写不敏感）。 */
const CREDENTIAL_KEYWORDS = [
  '密码', '口令', '密钥', '私钥', '验证码', '校验码', '动态码', '支付密码', '登录密码',
  'password', 'passwd', 'pwd', 'secret', 'token', 'apikey', 'api_key', 'api-key', 'otp', 'pin',
]

/** 关键词与值之间的显式分隔符。 */
const EXPLICIT_SEPARATOR = /(?:是|为|:|：|=|->|=>)\s*/u

const CREDENTIAL_RE = new RegExp(
  `(${CREDENTIAL_KEYWORDS.map((word) => word.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('|')})`,
  'giu',
)

/** 明显不像秘密的中文短语，避免“密码存在哪个管理器里”这类句子被误判。 */
const NON_SECRET_PREFIX = /^(?:存在|保存|放在|忘记|记得|忘了|管理|管理器|那个|这个|不要|不能|可以|已经|一直|都|在|和|与|或|的)/u

/**
 * 这个串看起来像不像一个秘密值。
 * @param {string} value
 */
export function isSecretShaped(value) {
  const text = String(value ?? '').trim()
  if (text.length < 4 || text.length > 80) return false
  if (NON_SECRET_PREFIX.test(text)) return false
  // 纯中文且不含数字/字母：更像是描述，不是密钥。
  if (!/\d/u.test(text) && !/[A-Za-z]/u.test(text)) return false
  if (text.length < 8) return /\d/u.test(text)
  return true
}

/** Shannon 熵（每字符比特）。 */
function shannon(text) {
  const counts = new Map()
  for (const char of text) counts.set(char, (counts.get(char) ?? 0) + 1)
  let entropy = 0
  for (const count of counts.values()) {
    const p = count / text.length
    entropy -= p * Math.log2(p)
  }
  return entropy
}

/** 凭据关键词 + 相邻值的检测（唯一需要上下文的一条规则）。 */
function scanCredentialAssignments(text) {
  const hits = []
  const consumed = []
  for (const keyword of text.matchAll(CREDENTIAL_RE)) {
    const start = keyword.index ?? 0
    if (consumed.some(([from, to]) => start >= from && start < to)) continue
    const keywordEnd = start + keyword[0].length
    const after = text.slice(keywordEnd)
    const separated = EXPLICIT_SEPARATOR.exec(after)
    let value = ''
    let end = keywordEnd
    if (separated && separated.index <= 8) {
      const rest = after.slice(separated.index + separated[0].length)
      const token = /^[^\s，。；、,;!?！？]{2,80}/u.exec(rest)
      if (token) {
        value = token[0]
        end = keywordEnd + separated.index + separated[0].length + token[0].length
      }
      // 显式写成“密码：xxx”时，纯 ASCII 令牌也算秘密（覆盖 abcd 这类纯字母短口令）；
      // 但仍放过“密码：用生日”这类中文描述，避免把说明当成密码拦下来。
      const asciiToken = /^[A-Za-z0-9!@#$%^&*()_+\-=\[\]{}:;,.?/~|]{4,}$/u.test(value)
      if (value !== '' && !isSecretShaped(value) && !/\d/u.test(value) && !asciiToken) value = ''
    } else {
      // 没有显式分隔符时，只接受“紧邻且形似密钥”的值，降低误杀。
      const rest = after.replace(/^[\s：:=]*/u, '')
      const token = /^[^\s，。；、,;!?！？]{4,80}/u.exec(rest)
      const candidate = token ? token[0] : ''
      if (isSecretShaped(candidate)) {
        value = candidate
        end = keywordEnd + (after.length - rest.length) + candidate.length
      }
    }
    if (value === '') continue
    hits.push({ id: 'credential', label: `“${keyword[0]}”后面的值`, severity: 'high', value })
    consumed.push([start, end])
  }
  return hits
}

/** 高熵长串：可能是密钥，也可能只是随机 ID，所以只给 medium。 */
function scanHighEntropy(text) {
  const hits = []
  for (const match of text.matchAll(/[A-Za-z0-9+/_=-]{24,128}/gu)) {
    const token = match[0]
    const entropy = shannon(token)
    const mixed = /[a-z]/u.test(token) && /[A-Z]/u.test(token) && /\d/u.test(token)
    if (!mixed || entropy < 3.2) continue
    hits.push({ id: 'high-entropy', label: '高熵长串（疑似密钥）', severity: 'medium', value: token })
  }
  return hits
}

/** 银行卡号（Luhn 校验），避免把普通长数字当成卡号。 */
function luhn(digits) {
  let sum = 0
  let double = false
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    let digit = digits.charCodeAt(index) - 48
    if (double) {
      digit *= 2
      if (digit > 9) digit -= 9
    }
    sum += digit
    double = !double
  }
  return sum > 0 && sum % 10 === 0
}

function scanBankCards(text) {
  const hits = []
  for (const match of text.matchAll(/(?<!\d)(?:\d[ -]?){15,19}(?!\d)/gu)) {
    const digits = match[0].replace(/[ -]/gu, '')
    if (digits.length < 15 || digits.length > 19) continue
    if (!luhn(digits)) continue
    hits.push({ id: 'bank-card', label: '银行卡号（通过 Luhn 校验）', severity: 'high', value: digits })
  }
  return hits
}

/**
 * 扫描一段文本里的敏感信息。
 * @param {unknown} input 待检查的正文
 */
/** 收集原始命中（含原值），供扫描与脱敏共用。内部使用，不要直接对外返回。 */
function collectHits(text) {
  const hits = []
  for (const rule of PATTERN_RULES) {
    for (const match of text.matchAll(rule.regex)) {
      hits.push({ id: rule.id, label: rule.label, severity: rule.severity, value: match[0] })
    }
  }
  hits.push(...scanBankCards(text))
  hits.push(...scanCredentialAssignments(text))
  hits.push(...scanHighEntropy(text))
  return hits
}

/**
 * 扫描一段文本里的敏感信息。返回的结果**不含原值**，只给规则名与掩码。
 * @param {unknown} input 待检查的正文
 */
export function scanSensitive(input) {
  const text = String(input ?? '')
  if (text.trim() === '') return { clean: true, blocking: false, findings: [] }

  // 同一个值命中多条规则时只留最严重的一条，避免提示刷屏。
  const byValue = new Map()
  for (const hit of collectHits(text)) {
    const previous = byValue.get(hit.value)
    if (!previous || (previous.severity === 'medium' && hit.severity === 'high')) byValue.set(hit.value, hit)
  }
  const findings = [...byValue.values()].map((hit) => ({
    id: hit.id,
    label: hit.label,
    severity: hit.severity,
    masked: maskValue(hit.value),
  }))
  return {
    clean: findings.length === 0,
    blocking: findings.some((finding) => finding.severity === 'high'),
    findings,
  }
}

/**
 * 把命中的值替换成占位符后返回。
 * 用于"要展示内容摘要但又不能带出秘密"的场合（例如健康报告里的 preview）。
 * @param {unknown} input
 * @returns {string}
 */
export function redactSensitive(input) {
  const text = String(input ?? '')
  if (text.trim() === '') return text
  const hits = collectHits(text)
  if (hits.length === 0) return text
  let out = text
  // 先换长的，避免短值先替换把长值切碎
  for (const hit of hits.sort((left, right) => right.value.length - left.value.length)) {
    out = out.split(hit.value).join(REDACTION_PLACEHOLDER)
  }
  return out
}

/**
 * 生成给用户看的一句话说明（不含原值）。
 * @param {{findings:Array<{label:string,severity:string,masked:string}>}} scan
 */
export function describeFindings(scan) {
  if (!scan || scan.clean) return ''
  return scan.findings.map((finding) => `${finding.label}：${finding.masked}`).join('；')
}
