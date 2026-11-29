# 忆匣（dsh-yixia）· 0.1.5 测试版

> 一个只在“需要回忆”时才打开的记忆匣。
> **0.1.5 测试版**：本地 BGE-small 24M 中文语义编码器（WASM，离线）+ 关键词混合检索；写入前敏感信息检查、记忆健康检查；10 个工具、55 项设置、77 个测试。安装包约 36MB，不含数据库、key、个人记忆或路径。
> 记忆可以带文件/图片；工具默认混合门槛 0.4；系统提示词会强制用户在问“记得”时先搜再答。
> 它记得住偏好、决定、经验与待办，但**默认不相信自己记得的东西**：记忆是低可信线索，当前对话永远优先。

- 版本：`0.1.5-test`（测试版；带 v 的才是正式版）
- 包名：`dsh-yixia`（插件行 id：`yixia`）
- 目录：`<你的插件目录>/0.1.5测试/`（本仓库不绑定某台设备的路径）
- 许可证：MIT
- 运行环境：DSH `0.2.1-rc.5`（peer `>=0.2.1-rc.1 <0.3.0-0`）、Node `>=22.13`

---

## 一、为什么改名叫「忆匣」

叫“长期记忆”的插件太多了，而且“记忆”这个词会让人误以为它记得的一定是真的。**忆匣**只承诺一件事：把旧记录收在匣子里，需要时打开看一眼；它不替你做判断，也不替当前对话下结论。

这个匣子有三个锁：
1. **当前对话优先**：记忆与用户此刻说的话冲突时，以用户此刻为准，不允许拿记忆反驳用户。
2. **默认低可信**：自动召回的内容会明确标注“旧记忆·低可信·不是用户当前发言”，涉及版本、配置、状态时必须先核对或询问。
3. **往事触发**：日常模式只有在你提到“上次/之前/记得”等往事线索时才自动打开匣子；生产模式默认根本不自动打开，需要时由模型主动检索。

---

## 二、这次最重要的修复：记忆不能冒充当前对话

上一版出过一次真实事故：记忆里存着“版本号是 v1.0.1 测试版”，而用户在后续对话里改口说“这是 v1.0.1 正式版 / 干脆叫 v1.0.2”。旧版把这些版本状态当成普通事实反复注入，模型分不清哪句是用户现在说的、哪句是记忆里的旧话，最后把版本号搞混了。

0.1.5-test 从多个层面堵住这个洞：

- **自动召回默认只在“往事线索”时发生**：日常模式检测“上次/上回/之前/以前/记得/回忆/继续/上次那个”等词；没有线索就不注入。生产模式默认关闭自动召回（`recallTrigger=off`）。
- **排除易过时标签**：带 `版本/version/发布/release/状态/status` 标签的记忆不会自动召回（手动搜索仍可找到）。旧版本、旧发布、旧状态不再有机会污染当前对话。
- **低可信标注**：注入消息开头写明“旧记忆·低可信·不是用户当前发言”，结尾写“当前对话优先”，每条带记录时间。
- **系统提示词强制规则**：明确禁止用记忆纠正用户、禁止复述记忆里的版本/配置/状态；只有用户主动问“你记得……”时才允许复述，并注明“记录于某时间，可能过时”。
- **会话预算**：每个会话自动召回累计字符有上限（默认 6000），用完即停，避免 token 消耗忽高忽低。
- **静音**：任何一条记忆都可以设为 `muted`，不再自动召回、不进入回顾，但手动搜索仍可见。
- **旧数据自动静音**：升级时，带“版本/发布/状态”标签的旧记忆自动设为静音。
- **强信号门槛**：至少命中 2 个查询词、或短语命中、或高分，才允许自动注入；一句无关的话不会带进一堆“看起来相关”的旧记忆。

这些规则不是让记忆消失，而是把它放回“线索”的位置。

---

## 三、日常模式 / 生产模式（严格分库）

| 维度 | 日常模式 daily | 生产模式 production |
| --- | --- | --- |
| 使用的库 | **只能日常库** | **只能生产库** |
| 自动召回 | 仅在往事线索时 | 默认关闭（需要时手动 search） |
| 每次最多 | 6 条 | 3 条 |
| 相关度门槛 | 0.14 | 0.30 |
| 注入字符上限 | 1600 | 900 |
| 召回类型 | 全部六类 | 不含“事件”，最低重要度 2 |
| 保存默认重要度 | 3 | 4 |
| 默认加密层数 | 2 层（快） | 10 层（强） |
| 典型场景 | 口味、作息、约定、生活事件 | 代码、项目、交付、踩坑经验 |

**严格隔离**：日常模式不能读写生产库，生产模式不能读写日常库；跨模式调用会直接报错。用户用 `/memory` 命令（人类入口）可以查看/导出所有库。

切换：插件设置页改 `mode`，或 `/memory mode daily|production`，热更新、不重启。

---

## 四、多库与 AI 库白名单

- 每个模式默认各 1 个库（「日常」「生产」），可继续新建；默认上限各 **50 个**（可调到 0=不限制，最大 1000）。
- 每个库有：名字、模式、描述、加密层数（0=跟随模式）、是否允许 AI 访问、条目数。
- **AI 只能使用当前模式、`aiEnabled=true`、且在 `allowedLibraries` 名单里的库**；名单留空表示所有开启 AI 的当前模式库。
- 默认写入当前模式的默认库（`defaultDailyLibrary` / `defaultProductionLibrary`）。
- 库管理工具 `memory_library`：list / create / update / delete；删除需 `confirm=true`，库非空时还要 `force=true`。
- 建议按用途分库：例如日常库「饮食」「作息」「家人」「旅行」，生产库「项目A」「项目B」「运维」「学习」。

---

## 五、加密：日常轻、生产重

### 5.1 层数与算法

- 每层 **AES-256-GCM**，随机 12 字节 IV，GCM 认证；每层密钥由主密钥通过 HKDF 派生（`layer:i`）。
- 生产库默认 **10 层**（可 6-16）；日常库默认 **2 层**（可 1-4）。单个库可覆盖层数。
- 信封头记录层数，因此改层数后旧数据仍能解密；信封格式 `dsm2:base64url`。
- **关于层数的实话**：所有层的密钥都由同一个主密钥经 HKDF 派生，所以层数只增加 CPU 开销，**不提升抗密钥泄露的能力**——拿到 `memory.key` 的人，1 层和 16 层一样能解。别把“10 层”当安全等级来挑。
- 只加密正文；类型、标签、重要度、库名、时间等元数据保持明文，用于过滤/统计。敏感正文不会以明文落库。

### 5.2 主密钥

- 主密钥是 32 字节随机数，保存在单独 key 文件（默认 `<DSH_HOME>/memory/memory.key`，权限 0600）。
- **数据库与 key 必须一起备份**；丢失 key 后已加密记忆无法恢复。
- `/memory key` 可查看 key 路径与指纹（不显示密钥本身）。
- 换机/PC：把 `memory.sqlite` 与 `memory.key` 一起拷走，用 `tools/memctl.mjs` 打开即可。
- **key 与数据库默认在同一目录**：这层加密真正防的只有“数据库文件被单独拷走/误发”，不防“能读 App 私有目录的人”。想拉开距离可以把 `keyPath` 指到别处，但那只是换个位置，仍在同一威胁模型里；口令派生密钥本版没做。

### 5.3 「灰文」

「灰文」是外层字符映射：把 base64url 的 64 个字符映射成 64 个千字文字符（天地玄黄……），用于把密文变成一段“看起来像古文”的文本。它是编码，不是额外密码学强度；真正的保密来自 AES-GCM 多层加密。

`memory_export format=huiwen` 或 `/memory export huiwen` 会导出灰文文件；`memctl decode` 可用 key 还原。格式说明见 `docs/灰文格式.md`。

### 5.4 旧数据

- v1/v2/v3/v4 旧库自动迁移到结构 v5（补 `library_id/enc/chars/confidence/pinned/muted/review_at`）。
- `autoEncryptLegacy` 默认开启：打开旧库时把明文旧条目按各自库默认层数加密。
- 带“版本/发布/状态”标签的旧条目会自动静音。

---

## 六、更多小功能

| 功能 | 说明 |
| --- | --- |
| 置顶 `pinned` | 排序加成、裁剪时最后删除；不会绕过低可信提示 |
| 置信度 `confidence` | 1-5，默认 3；低于 `recallMinConfidence` 不自动召回 |
| 静音 `muted` | 不自动召回、不进回顾，手动搜索仍可见 |
| 复核 `reviewAt` | 保存时 `reviewInDays` 设置；统计显示待复核数 |
| 回顾 `memory_recap` / `/memory recap` | 置顶优先，其次重要度、置信度、更新时间；排除静音/过期 |
| 同义词扩展 | 内置火锅↔麻辣、电脑↔PC、咖啡↔拿铁等；可在设置里增删；与本地语义检索互补 |
| 库模板式创建 | `memory_library create` 可指定模式、加密层数、AI 开关 |
| 搜索解释 | 返回 `matchedTerms`、`phraseHit`、score，模型能判断“像不像” |
| 记忆健康 | 统计加密条数、置顶、静音、待复核、库分布；`memory_health` 列出可疑/近似重复条目 |
| 本地语义检索 | BGE-small-zh-v1.5（24M，23MB）本地 WASM；全库向量 + 关键词混合 |
| 敏感信息检查 | 写入前拦截密码、密钥、验证码、证件号、银行卡号；命中只回显规则名与掩码 |
| 可选排序权重 | 7 维线性权重，合成数据训练，默认关闭；实测无收益，仅作研究产物 |
| 三种导出 | JSON（可移植）、Markdown（人读）、灰文（密文搬运） |
| PC 工具 | `tools/memctl.mjs`：info/libs/export/import/decode，不依赖 DSH |

---

## 七、检索：本地真语义 + 关键词混合

这一版不再用哈希词向量冒充语义，也不再只做关键词：

- **本地 BGE-small-zh-v1.5**：24M 参数的预训练中文句子编码器，512 维；int8 ONNX 约 23MB。
- 通过 vendored `transformers.js` + `onnxruntime-web`（WASM）在本机运行，**不联网、无原生依赖**。
- **全库向量扫描**：不再只重排关键词候选；零词交集的记忆也能被语义分捞出来。
- **混合打分**：默认 `0.65 × 语义 + 0.35 × 关键词`，可用 `semanticWeight` 调整；`minScore` 默认 **0.4**，直接过滤弱相关的混合结果。
- **先搜再答**：系统提示词把“记得/上次/我的偏好/我让你记住”等触发词写成必须调用 `memory_search`；不搜就答个人问题视为违反规则。
- **通用语义别名**：机器→电脑/主机/机箱、上下班→通勤、毛孩子→宠物/猫、敲键盘→写代码、屏幕→显示器、热→火锅。人工维护的小词表，不是模型。
- 首次检索会把当前模式可用库的正文编码进内存索引；库越大第一次越慢，之后走缓存，写入/修改的条目会重新编码。
- 模型缺失/损坏/加载失败时自动回落到纯关键词，不影响插件启动。

**实测（用你给的 6 条零词交集查询，在一组 11 条合成记忆上）**：6 条目标全部排第 1。  
这不是“通用语义搜索已解决”的证明；它只能说明这个小模型 + 混合排序在这组例子上有效。

**边界**：

- BGE-small 是 24M 小模型，不是大语言模型；长尾实体、专业术语、需要推理的关系仍会错。
- 首次索引会编码整库；5000 条可能要几十秒到几分钟，取决于设备。
- 关键词仍然必要：数字型号、精确 ID、日期这些，语义模型不擅长。
- 没有从零训练一个“强 50M 语义模型”。我们确实训练过 49.92M 词向量（36.5M 词、200MB 语料），但它在零词交集上失败，所以没有拿它冒充正式语义；这一版用的是预训练 BGE + 本机索引，训练实验记录在 `docs/模型说明.md`。

---

### 七点一、记忆可以带文件/图片

- `memory_save` 新增 `attachments: [{ path: "/sdcard/.../x.png" }]`；附件按库的加密层数加密后存 SQLite。
- `memory_search` 结果带附件元数据（id/name/mime/size）；`memory_attachment` 把附件解密写回本地路径，图片再用图片工具打开。
- 默认单条最多 5 个附件、单个 10MB；可调 `maxAttachmentsPerMemory` / `maxAttachmentBytes`。
- 附件名和正文一起参与检索；附件内容本身不 OCR、不解析（图片只按文件名/说明匹配）。
- 导出默认只带附件元数据；JSON 可 `includeAttachments=true` 带 base64（明文，慎分享）。

## 八、十个工具

1. `memory_save`：写入正文、类型、标签、重要度、置信度、置顶、静音、复核天数、库。
2. `memory_search`：本地 BGE 语义 + 关键词混合检索；返回混合 score；默认门槛 0.4；支持 kind/library/tags/minImportance/minConfidence/includeMuted。
3. `memory_update`：改正文/类型/标签/重要度/置信度/置顶/静音/复核/换库；改正文或换库会按目标库层数重加密。
4. `memory_forget`：永久删除（只能删当前模式 AI 可用库里的条目）。
5. `memory_stats`：模式、结构版本、加密/置顶/静音/待复核、库分布、标签。
6. `memory_recap`：回顾置顶/重要/高置信/近期记忆。
7. `memory_export`：Markdown / JSON / 灰文。
8. `memory_library`：库管理（list/create/update/delete）。
9. `memory_health`：健康检查——过期/静音/待复核/低置信/无标签/含敏感信息，以及近似重复（可能就是冲突或冗余）的记忆对。只按可判定规则统计，不做语义判断。
10. `memory_attachment`：取回文件/图片附件，解密写到本地 path；图片再用图片工具打开。

所有工具都受严格模式隔离与 AI 库名单约束。

---

## 九、55 项设置（摘要）

| 类别 | 关键设置 |
| --- | --- |
| 模式 | `mode`、`enabled`、`storePath`、`keyPath` |
| 召回 | `autoRecall`、`recallTrigger`、`recallEveryTurn`、`recallLimit`、`recallMinScore`、`recallMaxChars`、`includeKinds`、`minImportance`、`recallMinConfidence` |
| 可信/防混淆 | `trustLevel`、`recallExcludeTags`、`recallMinMatchedTerms`、`recallSessionBudget`、`recallRepeatWindow`、`pinnedBoost` |
| 库 | `dailyLibraryLimit`、`productionLibraryLimit`、`allowedLibraries`、`defaultDailyLibrary`、`defaultProductionLibrary` |
| 加密 | `encryptionEnabled`、`dailyEncryptionLayers`、`productionEncryptionLayers`、`autoEncryptLegacy` |
| 保存/去重 | `defaultKind`、`saveImportance`、`dedupe`、`similarityThreshold`、`maxContentChars` |
| 检索 | `searchDefaultLimit`、`fuzzySearch`、`synonymExpansion`、`synonyms`、`useTrainedRanker` |
| 安全 | `sensitiveGuard`（block/warn/off） |
| 语义 | `semanticSearch`（on/off）、`semanticWeight`（默认 0.65）、`searchMinScore`（默认 0.4） |
| 附件 | `maxAttachmentsPerMemory`（默认 5）、`maxAttachmentBytes`（默认 10MB） |
| 维护 | `maxMemories`、`pruneProtectImportance`、`exportDir`、`enableCommands`、`logLevel`、`autoTagMode`、`modeTagBoost`、`guidance` |

全部字段 volatile：设置页保存即生效，不重启、不重建数据库连接。

---

## 十、`/memory` 命令

```
/memory stats
/memory list 20
/memory recap 12
/memory search 火锅
/memory forget 12
/memory export json
/memory export markdown 日常
/memory export huiwen
/memory mode daily|production
/memory lib list
/memory lib create 项目A production
/memory lib delete 项目A confirm
/memory encrypt
/memory key
/memory check
/memory backup
/memory help
```

人类命令可以访问所有库，不受 AI 名单/模式隔离限制。

---

## 十一、可移植性：搬到其他软件

### 11.1 JSON（推荐）

`memory_export format=json` 输出稳定结构：

```json
{
  "format": "dsh-memory-export",
  "version": 2,
  "exportedAt": "2026-11-28T09:00:00Z",
  "libraries": [{ "name": "日常", "mode": "daily", "description": "", "encryptionLayers": 0, "aiEnabled": true }],
  "count": 1,
  "memories": [{
    "id": 1, "library": "日常", "libraryId": 1, "mode": "daily",
    "kind": "preference", "tags": ["饮食"], "importance": 4, "confidence": 3,
    "pinned": false, "muted": false, "reviewAt": null,
    "content": "用户喜欢周五晚上吃火锅", "createdAt": "2026-11-17T09:00:00Z",
    "updatedAt": "2026-11-17T09:00:00Z", "expiresAt": null, "hits": 0
  }]
}
```

其他软件直接读 `memories[].content` 即可；字段含义见 `docs/迁移到其他软件.md`。

### 11.2 Markdown

按库、类型分组，带模式/加密/置顶/置信度/时间，适合阅读、粘贴到笔记软件。

### 11.3 灰文（带密搬运）

每行一条元数据 JSON + 一行 `灰文:` 密文；需要配套 key 文件与 `memctl decode`。

### 11.4 PC / Termux

```sh
node tools/memctl.mjs info   --db memory.sqlite --key memory.key
node tools/memctl.mjs export --db memory.sqlite --key memory.key --format json --out backup.json
node tools/memctl.mjs import --db memory.sqlite --key memory.key --file backup.json
node tools/memctl.mjs decode --key memory.key --file memory.huiwen --out plain.json
```

`memctl` 只依赖 Node 内置 `node:sqlite` 与 `crypto`，不需要安装 DSH；Windows/macOS/Linux/Termux 均可。DSH 桌面版也可以直接安装同一个 tgz。

---

## 十二、安装与目录

- 安装包：`dsh-yixia-0.1.5-test.tgz`（本仓库 Release 附件；模型已打包，不需要额外下载或构建）
- 目录：解压/安装到 DSH 的插件目录即可，本仓库不包含某台设备的绝对路径
- 运行时：`<DSH_HOME>/profiles/android/node_modules/dsh-yixia/`
- 插件行 id：`yixia`

安装：DSH「扩展 / 插件」→ 从本地文件安装 → 选 tgz → 启用 → 完全退出并重开 DSH。用 pnpm 的话，也可以把 tgz 加入 profile 依赖并把 `dsh-yixia` 加入 bundles。

**无障碍**：忆匣本身不直接调用无障碍 API；如果要使用 DSH 的屏幕读取/操作能力，需要在系统里开启 DSH 的无障碍服务。

---

## 十三、兼容与迁移

- 数据库 v1/v2/v3 → v4 自动迁移（幂等）：补 `library_id/enc/chars/confidence/pinned/muted/review_at`，按 mode 归入默认库，旧版本/发布/状态记忆自动静音。
- v1.0.x 的配置字段名保留（本版新增字段有默认值）；旧工具参数兼容，输出只增字段。
- 加密层数写在信封头，改配置不破坏旧数据；只有换 key 才会导致旧密文不可读。
- 服务可选：`systemPrompt`、`commands`、`settings` 缺失时自动降级。
- 已用 v1 结构样本库做迁移验证：结构 v5、旧数据保留、版本类记忆静音。

---

## 十四、性能与测试

- 77 个自动化测试：库/模式隔离、加密解密、迁移、去重、置顶/置信/静音/复核/回顾、同义词、自动召回触发/预算/排除标签、工具输出 schema、命令；另加敏感信息检测、健康报告、排序权重与训练可复现性。
- 训练脚本可复现：同一种子两次训练的权重与指标完全一致（有测试守着这一点）。
- 检索行缓存：5000 条热检索仍在十几毫秒级（v1.0.1 实测 93.94ms → 12.11ms）；本版增加置信度/置顶计算，开销很小。
- 加密成本：每条正文按层数加密；生产 10 层适合高端设备，日常 2 层优先速度。
- 解密缓存在内存，按 (id, updated_at) 复用；写入只失效对应条目。

---

## 十五、跨平台与第二次优化

- **Android / DSH App**：路径由 `DSH_HOME` / `profileContext` 推导；key 文件 0600；屏幕能力需要 DSH 无障碍服务。
- **Windows**：路径用 `path` 模块；`~` / `%USERPROFILE%` 可展开；`chmod 0600` 在 Windows 只能设置只读位，请依赖用户目录 ACL；备份/导出文件名不含冒号。
- **macOS / Linux**：POSIX 权限 0600；WAL + synchronous NORMAL；关闭时 `wal_checkpoint(TRUNCATE)`。
- **Termux**：Node >=22.13 即可运行 `memctl`；不需要 DSH。
- **迁移前备份**：结构升级前自动 `VACUUM INTO` 到 `.bak-vN-时间`；失败只告警不阻断。
- **完整性**：`/memory check` 或 `memctl check` 跑 `PRAGMA integrity_check`；可设置打开时 `quick_check`。
- **并发**：每次检索读取 `PRAGMA data_version`，其他进程写入后本进程缓存自动失效；SQLite `busy_timeout=5000`。
- **原子导出**：先写 `.tmp-pid` 再 rename，避免半截文件；导出文件权限 0600（POSIX）。
- **安全删除**：`PRAGMA secure_delete=ON`，减少已删除内容的残留。
- **key 创建**：`wx` 原子创建，双进程同时首次启动不会互相覆盖。
- **0.1.5-test 的边界**：新增敏感检查、健康检查；数据库结构仍为 v4，不宣称这些能力能替代真正的安全边界或语义检索。

详细：`docs/跨平台.md`、`docs/安全说明.md`。
发布物边界：`PRIVACY.md`。

## 十六、隐私

- 数据保存在本地 SQLite；不联网、不调模型、不上传。
- 主密钥保存在本地 key 文件；备份时请把 DB 与 key 一起保存。
- 导出 JSON/Markdown 是**明文**，请自行保管；灰文是密文但依赖 key。
- 不要保存密码、验证码、密钥、完整证件号；即使加密，也没有必要冒这个风险。
- **安装包本身不含**数据库、key、真实记忆、设备路径、邮箱或提交者身份；没有检索模型，也没有模型训练语料。可选排序权重是通用合成数据，不包含用户记忆。

---

## 十七、故障排查

| 现象 | 处理 |
| --- | --- |
| 插件页看不到「忆匣」 | 确认 bundles 含 `dsh-yixia`，完全重启 DSH |
| 工具报“没有 AI 可用的库” | 到设置/`memory_library` 开启当前模式的库并加入 allowedLibraries |
| 跨模式报错 | 日常只能用日常库，生产只能用生产库；切换模式或新建对应模式的库 |
| 解密失败 | key 文件与数据库不配套；恢复对应 key 或从 JSON 备份导入 |
| 自动召回从不出现 | 生产模式默认关闭；日常需要往事线索；检查 excludeTags、预算、置信度 |
| 记忆与当前对话冲突 | 以当前对话为准；把旧记忆 `muted=true` 或删除 |
| 导出灰文为空 | 需要开启加密且库层数>0 |
| 忘记 key | 已加密内容无法恢复；用 JSON 明文备份重新导入 |

---

## 十八、限制与路线图

- **语义模型有限**：BGE-small 24M，长尾/精确型号仍会错；首次索引慢；不是通用语义搜索的保证。
- **token 仍非绝对稳定**：有每轮/每会话上限与触发条件，但长对话、多库、不同加密层数下仍会波动。
- **加密只覆盖正文**：标签/类型/库名等元数据明文；需要全字段加密时应换设计。
- **低可信是提示层**：模型仍可能误用记忆；系统提示词与召回标注只能降低概率，不能数学保证。
- **多库管理仍是工具/命令级**：没有专门的图形化管理页。
- **未做导入 GUI**：JSON/memctl 导入是命令行。
- **导出是明文**：`json` / `markdown` 导出即解密（已加提示与 `includeContent=false` 选项），只有 `huiwen` 是密文。
- **敏感信息检查只是模式匹配**（0.1.5-test 新增）：能拦住“密码：xxx”“sk-xxx”“验证码 123456”这类手滑，会漏也会误杀，不能当安全边界；密码本就不该放进记忆。
- **没有真正的冲突检测**：`memory_health` 只能按字符相似度找出"像但没合并"的条目，理解不了"这两条说的不是一回事"。矛盾时仍按分数一起返回，判断责任在模型。
- **训练出的排序权重没有实测收益**：见 18.5 节。它是可复现的研究性产物，不是性能提升。

后续：口令派生密钥、embedding 适配器、库级图形管理、冲突检测、记忆健康报告、自动摘要卡、按会话的临时库。

---

## 十八点五、关于"训练出来的排序模型"

0.1.5-test 里确实带了一个训练出来的模型，先把话说清楚它是什么：

- 它是 **7 维线性排序权重**，不是语言模型，参数量 7 个。
- 训练脚本：`node tools/train-ranker.mjs`，产物 `lib/ranker-weights.json`，随包发布。
- 训练方式：内置 40 条合成语料 → 用目标记忆的片段当查询 → 正样本是目标、负样本是同查询下的其它记忆 →
  pairwise logistic（RankNet）梯度下降 → 按记忆分组切分训练/留出集，避免泄漏 → 5 个随机种子重复，
  报告均值与胜率。
- 特征计算直接导入 `lib/search.js` 的 `buildContext`/`featuresOfRow`，训练和线上用的是同一份代码。

**实测结果（诚实版）**：

| 指标（5 轮均值，含难样本） | 手写权重 | 训练权重 |
| --- | --- | --- |
| MRR | 0.8231 | 0.8239 |
| Recall@1 | 0.8000 | 0.8000 |
| Recall@3 | 0.8348 | 0.8348 |

**结论：没有可测量的收益**（+0.0008 MRR，2 胜 2 负 1 平）。原因是这 7 个特征本来就是人工设计好的，
线性配比已经接近最优；真正的瓶颈是"关键词 vs 语义"，不是权重怎么配。

所以设置项 `useTrainedRanker` **默认 false**：默认行为与 v0.1.0 完全一致，不会因为多了一个 json
就悄悄改变检索结果。想试可以在设置页打开。

还有一个训练中发现的问题：合成语料里的查询都是正文片段，标签/新鲜度/置信度这些特征几乎不出现，
模型就把它们压成了 0——放到真实使用里会直接废掉"按标签搜"。所以加了**先验下限**：
最终权重不得低于手写值的 50%，数据评不出来的维度不许被训练抹掉。

---

## 十八点六、语义模型与训练实验

### 正式版用的模型

- `BAAI/bge-small-zh-v1.5` 的 int8 ONNX 转换，24M 参数，512 维；预训练中文句子编码器。
- 本地 WASM 推理，模型和运行库都在安装包里；首次使用不需要下载。
- 只做**编码 + 全库余弦 + 与关键词混合**；没有调用远端 API。

### 从零训练的 49.92M 实验（未随包发布）

为了回答“能不能自己训练一个 50M”，我们在设备上做了真实实验：

- 数据从 39MB 指令语料扩到约 **200MB**：中文维基抽取 100MB + 100 万条通用合成句 + 原有语料。
- 分词后 **36,508,056 词 / 2,779,830 句**；词表 96k，维度 260。
- 参数量 **49,920,000**（输入/输出两套 CBOW 词向量），int8 约 50MB；5 epoch。
- 结果：词向量平均在“机器规格→ITX 机箱”“毛孩子→橘猫”“上下班→通勤”等零词交集上仍然失败。
- 原因不是数据不够一星半点，而是**词向量平均没有句子组合能力**；继续堆 50M 词向量不会自动变成句子语义模型。

所以正式版没有把 49.92M 词向量塞进安装包，而是用 24M 的预训练 BGE 做真语义，再把关键词和人工别名作为兜底。这个取舍写在 README 里，不藏。

### 实测

- 6 条零词交集查询：全部目标 top-1（11 条合成记忆）。
- 不是通用 benchmark；只是这组例子的结果。
- 长尾/精确型号仍可能失败；首次索引慢；模型 23MB。

## 十九、设置逐项说明
## 十九、设置逐项说明（55 项）

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `mode` | daily | 运行模式：daily 日常 / production 生产；切换后立即生效 |
| `enabled` | true | 总开关；关闭后工具拒绝、不召回、不注入说明 |
| `storePath` | 空 | 数据库路径；空 = `<DSH_HOME>/memory/memory.sqlite` |
| `autoRecall` | true | 自动召回总开关 |
| `recallEveryTurn` | true | true=跟随模式；false=两种模式都只首轮召回 |
| `recallLimit` | 0 | 0=按模式；1-10 覆盖每轮条数 |
| `recallMinScore` | -1 | -1=按模式；0-1 覆盖相关度门槛 |
| `recallMaxChars` | 0 | 0=按模式；200-8000 覆盖单次字符上限 |
| `includeKinds` | [] | 空=按模式；非空=召回类型白名单 |
| `minImportance` | 0 | 0=按模式；1-5 覆盖最低重要度 |
| `recallRepeatWindow` | 1 | 最近 N 轮注入过的 id 不再重复注入；0=关闭 |
| `recallSessionBudget` | 6000 | 每会话自动召回累计字符上限；0=不限制 |
| `recallMinMatchedTerms` | 2 | 强信号门槛：至少命中几个查询词 |
| `recallTrigger` | auto | auto=按模式（日常往事线索/生产关闭）；off/past-reference/always |
| `recallExcludeTags` | 版本/发布/状态… | 自动召回排除这些标签；手动搜索不受限 |
| `trustLevel` | low | low=低可信提示+禁止拿记忆纠正用户；normal=常规 |
| `recallMinConfidence` | 2 | 低于该置信度不自动召回 |
| `pinnedBoost` | 0.3 | 置顶记忆排序加成 |
| `synonymExpansion` | true | 查询同义词扩展开关 |
| `synonyms` | 火锅/咖啡/电脑… | 同义词表，可增删 |
| `modeTagBoost` | 0.2 | 同模式记忆排序加成 |
| `autoTagMode` | true | 保存时自动加 `mode:<模式>` 标签 |
| `guidance` | true | 是否往系统提示词加说明 |
| `defaultKind` | fact | 保存默认类型 |
| `saveImportance` | 0 | 0=按模式；1-5 覆盖默认重要度 |
| `dedupe` | true | 是否去重 |
| `similarityThreshold` | 0.9 | 近似去重阈值；0=只完全相同 |
| `maxMemories` | 5000 | 总条数上限 |
| `pruneProtectImportance` | 4 | 重要度 >= 该值最后删除；置顶更后 |
| `maxContentChars` | 4000 | 单条正文最大字符数 |
| `searchDefaultLimit` | 8 | 搜索默认条数 |
| `exportDir` | 空 | 导出目录；空 = `<DSH_HOME>/memory/exports` |
| `enableCommands` | true | 是否启用 `/memory` 命令 |
| `fuzzySearch` | true | true=中文二元词/英文单词；false=完整子串 |
| `logLevel` | warn | silent/warn/debug |
| `dailyLibraryLimit` | 50 | 日常库上限；0=不限制（最多 1000） |
| `productionLibraryLimit` | 50 | 生产库上限；0=不限制（最多 1000） |
| `allowedLibraries` | [] | AI 可用库名单；空=所有开启 AI 的当前模式库 |
| `defaultDailyLibrary` | 日常 | 日常默认写入库名 |
| `defaultProductionLibrary` | 生产 | 生产默认写入库名 |
| `encryptionEnabled` | true | 新写入正文是否加密 |
| `keyPath` | 空 | key 文件路径；空 = `<DSH_HOME>/memory/memory.key` |
| `dailyEncryptionLayers` | 2 | 日常默认加密层数 1-4 |
| `productionEncryptionLayers` | 10 | 生产默认加密层数 6-16 |
| `autoEncryptLegacy` | true | 打开旧库时自动加密明文旧数据 |
| `autoBackupBeforeMigration` | true | 结构升级前 VACUUM INTO 一致性备份 |
| `checkIntegrityOnOpen` | false | 打开时 quick_check；也可 `/memory check` |
| `backupDir` | 空 | 备份目录；空 = `<DSH_HOME>/memory/backups` |

## 二十、使用场景

**日常：口味与作息。** 用户说“我周五晚上一般吃火锅，微辣”。保存为日常库 preference，置信度 4。下次用户说“你还记得我上次说喜欢吃什么吗”，往事线索触发召回，注入消息标注低可信、记录时间；模型只把它当线索，不会替用户断言“你一定爱吃火锅”。

**日常：生活事件。** “下周三家人过生日”。保存 todo，`expiresInDays=30`、`reviewInDays=7`。到期后不再自动召回；待复核计数提醒整理。

**生产：项目决策。** “这个项目不要用 pnpm，用 npm；记忆库放 SQLite”。保存生产库 decision，10 层加密。生产模式默认不自动召回；动手前模型主动 `memory_search`，搜到后按项目约定执行。

**生产：踩坑经验。** “Android 上没有 Shizuku 时 screen_read 仍可用，但 adb_shell 会失败”。保存 lesson，标签“安卓/Shizuku”；下次遇到设备操作先检索。

**多库分项目。** 生产库建“项目A/项目B/运维”，AI 白名单只放当前项目库；切换项目时调整 allowedLibraries，避免旧项目记忆干扰。

**静音旧版本。** 旧记忆“版本是 v1.0.1”被自动静音；用户改口“现在叫 v1.0.2”时，模型以当前对话为准。用户也可以手动 `memory_update muted=true`。

**可移植。** 换手机或搬到电脑：导出 JSON 给其他软件；或者把 `memory.sqlite` + `memory.key` 拷到 PC，用 `memctl` 打开继续读写。

**回顾。** 每天说“回顾一下最近记了什么”，`memory_recap` 按置顶、重要度、置信度、时间给出清单；静音和过期不会出现。

## 二十一、常见问题

**问：为什么自动召回经常不出现？** 日常模式只在“上次/之前/记得”等往事线索时触发；生产模式默认关闭。需要时让模型 `memory_search`，或在设置里把 `recallTrigger` 改成 `always`（不推荐）。

**问：记忆会不会又和当前对话搞混？** 默认低可信、往事触发、排除版本/状态标签、会话预算、强信号门槛；注入消息明确写“不是用户当前发言”。但这是提示层，不是数学保证；重要状态以当前对话/文件为准。

**问：语义搜索准吗？** 正式版用本地 BGE-small（24M）+ 关键词混合；零词交集例子能命中，但长尾/精确型号仍会错。首次索引慢；不是大模型，不承诺“通用语义”。

**问：加密层数越多越安全吗？** 层数增加会提高暴力破解成本，但真正的安全取决于 key 文件是否泄露；10 层适合高端设备，日常 2 层优先速度。丢失 key 无法恢复。

**问：能放多少个库？** 默认日常 50、生产 50；可调到 0=不限制（硬上限 1000）。数量过多会拖慢启动/检索。

**问：为什么旧记忆没加密？** 升级时会自动加密（`autoEncryptLegacy=true`）；若关闭过该开关，可运行 `/memory encrypt`。

**问：PC 能用吗？** 能：同一个 tgz 可装桌面 DSH；`memctl` 可脱离 DSH 读写/导出/导入。

## 二十二、变更日志


### 0.1.1（2026-11-28）· 忆匣正式版

- 写入前敏感信息检查（`sensitiveGuard`，默认 block）；命中只显示规则名与掩码。
- 新增 `memory_health`：过期/静音/待复核/低置信/无标签/疑似敏感/近似重复。
- `memory_recap` 返回被静音隐藏的条数；`memory_export` 支持 `includeContent=false` 与明文提示。
- 语义检索改用本地 BGE-small（24M）预训练编码器 + 全库向量 + 关键词混合；从零训练的 49.92M 词向量实验因零词交集失败未随包发布。
- 可选可训练排序权重，默认关闭；实测无明显收益，如实保留。
- 55 项设置、10 个工具、77 个测试；安装包不含模型，开箱即用（关键词检索）。
- 训练语料与权重已去除个人示例，只保留公开语料与通用合成句。
### 0.1.0（2026-11-28）· 忆匣正式版

- 更名「忆匣」，包名 `dsh-yixia`，版本重置为 0.1.0。
- 集成此前全部经验：日常/生产严格分库、多库与 AI 白名单、分层加密、低可信、往事触发、会话预算、版本/状态排除、迁移。
- 新增置顶、置信度、静音、复核、回顾、同义词扩展、8 个工具、48 项设置。
- 旧版本/发布/状态记忆升级时自动静音。
- 50 个测试；PC memctl；JSON/Markdown/灰文导出。

### 1.0.2（未发布，内部迭代）

- 多库、加密、低可信等基础能力；后并入 0.1.0。

### 1.0.1 / 1.0.0

- 单库、日常/生产模式、SQLite、自动召回、14/26 项设置。

---

## 二十三、数据与加密细节

v0.1.0 的数据库结构（`PRAGMA user_version = 4`）：

| 表/列 | 作用 |
| --- | --- |
| `libraries` | 库名、模式、描述、每库加密层数、AI 开关、时间 |
| `memories.library_id` | 所属库；日常/生产严格隔离的基础 |
| `memories.enc` | 0=明文，1=dsm2 密文 |
| `memories.chars` | 明文字符数（统计用，不解密） |
| `memories.confidence` | 置信度 1-5 |
| `memories.pinned` | 置顶 0/1 |
| `memories.muted` | 静音 0/1 |
| `memories.review_at` | 复核时间 |
| `memories.mode` | 冗余的模式列，便于过滤 |

加密信封格式：`dsm2:` 前缀 + base64url(版本字节 + 层数字节 + 嵌套密文)。每一层是 `12 字节 IV + 16 字节 GCM tag + 密文`；从最外层往内逐层解密。层数写在信封头，所以把某库从 10 层改成 8 层后，旧 10 层数据仍可读。主密钥 32 字节随机数，保存在 0600 的 key 文件；HKDF 以固定 salt 和 `layer:i` 派生每层密钥。AES-GCM 自带完整性校验，密钥不对会直接报“解密失败”，不会返回垃圾明文。

灰文字母表是 64 个互不重复的千字文字符（天地玄黄宇宙洪荒……菜重芥姜），把 base64url 的每个字符一一映射过去；解码只需反向映射。它不增加密码学强度，只让密文更适合以文本方式搬运；真正的保密来自 AES-GCM 多层加密与 key 文件。

内存中的解密结果按 `(id, updated_at)` 缓存；写入/更新只失效对应条目；检索行缓存按库集合缓存，避免每轮重复解密。统计不解密正文，只用 `chars` 与明文元数据。

## 二十四、记忆可信规则（逐条）

1. 记忆是旧记录，不是事实，也不是用户刚说的话；当前对话、当前文件、当前网页优先。
2. 禁止用记忆纠正用户；冲突时以用户当前说法为准，并考虑 `muted`/删除旧条目。
3. 涉及版本号、配置、当前状态、“现在是什么”时，必须现场核对或询问，不得复述旧记忆。
4. 只有用户明确问“你记得……”时才复述记忆，并注明“记录于某时间，可能过时”。
5. 自动召回只在往事线索（日常）或用户主动要求（生产 search）时发生；默认不打扰。
6. 低置信（默认 <2）、静音、过期、版本/发布/状态标签的条目不自动召回。
7. 自动召回有每轮字符上限与会话总预算；预算用完即停，不为了“多记一点”牺牲当前对话。
8. 记忆里的“高重要度/置顶”只影响排序与保护，不改变低可信属性。

## 二十五、许可


MIT。见 `LICENSE`。
