# 变更日志

## 0.1.5 测试版（2026-11-29）

### 检索

- 混合检索明确为一个混合分：`semanticWeight × BGE 语义分 + (1-semanticWeight) × 关键词分`，默认 0.65/0.35；门槛 `searchMinScore` 默认 **0.4**，不再把大量弱相关记忆弹出来。
- `memory_search` 的 `minScore` 默认改用 `searchMinScore`（0.4），仍可手动覆盖。
- 自动召回日常/生产的最低混合分也统一到 0.4。

### 让 AI 真的会用

- 系统提示词改成“先搜再答 / 先搜再存”的硬规则：用户说“记得/上次/我的偏好/我让你记住/继续那个”或涉及个人上下文时，必须先 `memory_search`；不搜就答视为违规。
- 用户说“记住/以后/我喜欢/我决定”时，先 `memory_search` 查重再 `memory_save`。
- 明确文件/图片流程：`memory_save.attachments` 保存，`memory_attachment` 取回路径。
- 提示词只带用法，不带任何个人信息。

### 文件/图片

- 记忆可带附件（文件/图片），附件按库加密层数加密后存 SQLite。
- 新增 `memory_attachment`：解密写回本地路径，图片可用图片工具打开。
- 默认单条 5 个附件、单个 10MB；`maxAttachmentsPerMemory` / `maxAttachmentBytes` 可调。
- 搜索/保存结果带附件元数据；删除记忆级联删除附件；JSON 导出可选 `includeAttachments`。

### 版本与规模

- 版本 `0.1.5-test`，显示“0.1.5 测试版”；带 v 的才是正式版，测试版不叫 v。
- Config 52 → 55（新增 `searchMinScore`、`maxAttachmentsPerMemory`、`maxAttachmentBytes`）。
- 工具 9 → 10（新增 `memory_attachment`）。
- 测试 75 → 77。
- 数据库结构 v4 → v5（新增 attachments 表，自动迁移）。

### 隐私

- 安装包仍不含数据库、key、真实记忆、设备路径、账号、邮箱；附件只存在用户本机数据库。
- 初始安装不写任何“示例记忆”，系统提示词只含用法。

## 0.1.1（2026-11-28）

### 语义检索

- 用本地 **BGE-small-zh-v1.5**（24M 参数、512 维、int8 ONNX 约 23MB）做中文句子编码；通过 vendored `transformers.js` + `onnxruntime-web`（WASM）在本机运行，不联网、无原生依赖。
- 全库向量余弦 + 关键词混合（默认 0.65/0.35，`semanticWeight` 可调）；零词交集的记忆也能被检索到。
- 通用语义别名（机器→电脑/主机/机箱、上下班→通勤、毛孩子→宠物/猫、敲键盘→写代码、屏幕→显示器、热→火锅），人工维护、不含个人信息。
- 首次检索编码当前库建内存索引；模型缺失/损坏自动回退关键词。

### 数据与训练实验

- 语料从 39MB 扩到约 200MB：中文维基抽取 100MB + 100 万条通用合成句 + 原指令语料。
- 真实训练 **49,920,000 参数** CBOW 词向量（96k 词表 × 260 维 × 2，36,508,056 词，5 epoch，int8 约 50MB）。
- 该词向量在零词交集上仍然失败；未随正式包发布。正式版改用预训练 BGE，训练实验记录在 `docs/模型说明.md`。
- 6 条零词交集例子在 11 条合成记忆上全部 top-1；不是通用 benchmark。

### 安全/记忆

- 写入前敏感信息检查（`sensitiveGuard`，默认 block），命中只给规则名与掩码。
- `memory_health`：过期/静音/待复核/低置信/无标签/疑似敏感/近似重复。
- `memory_recap` 返回被静音隐藏的条数；`memory_export` 支持 `includeContent=false` 与明文提示。
- 可选 7 维排序权重，默认关闭；实测无明显收益，如实保留。

### 变更

- Config 48 → 52：新增 `sensitiveGuard`、`useTrainedRanker`、`semanticSearch`、`semanticWeight`。
- 工具 8 → 9：新增 `memory_health`。
- 测试 50 → 75；安装包约 36MB（含 BGE 模型与 WASM 运行库），不含数据库/key/路径/个人信息。

## 0.1.0（2026-11-28）· 忆匣正式版（第二次优化）

### 第二次优化（同日）

- 跨平台：Android / Windows / macOS / Linux / Termux；路径支持 `~`、`~/`、`~\`、`%USERPROFILE%`、`$HOME` 展开；Windows ACL 说明；`memctl` 可在 PC/Termux 独立运行。
- 安全：迁移前 `VACUUM INTO` 备份、完整性检查、原子导出、`secure_delete`、key `wx` 原子创建、WAL checkpoint。
- 稳定：SQLite `busy_timeout=5000`、`PRAGMA data_version` 并发缓存失效、`quick_check` 可选、备份/检查命令。
- 新增 `autoBackupBeforeMigration`、`checkIntegrityOnOpen`、`backupDir` 三项设置（共 48 项）。
- 50 个测试；版本号保持 0.1.0，结构仍为 v4。

### 首个 0.1.0

- 更名「忆匣」，包名 `dsh-yixia`，版本重置为 0.1.0。
- 记忆与当前对话分离：低可信、往事触发、排除版本/状态标签、会话预算、旧版本记忆自动静音。
- 严格分库：日常只用日常库，生产只用生产库；多库（各 50）、AI 库白名单。
- 加密：生产默认 10 层 AES-256-GCM，日常默认 2 层；key 文件 0600；灰文导出。
- 小功能：置顶、置信度、静音、复核、回顾、同义词扩展。
- 8 个工具、48 项设置；JSON/Markdown/灰文导出；PC memctl。
- 迁移 v1/v2/v3 → v4；46 个测试（第二次优化后 48 个）。

## 1.0.x（历史）

- 1.0.1 测试版：日常/生产双模式、26 项设置、检索缓存（5000 条热检索 93.94ms → 12.11ms）、近似去重、v1→v2 迁移。
- 1.0.0：单库、SQLite、自动召回、14 项设置、Markdown/JSON 导出。
