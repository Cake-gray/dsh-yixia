# 隐私与发布物（忆匣 0.1.5-test）

## 安装包里没有

- 记忆附件（文件/图片）及其解密副本；

- 数据库（`memory.sqlite`）、key（`memory.key`）、备份、日志；
- 真实记忆、聊天记录、账号、邮箱、手机号、证件号；
- 设备绝对路径、用户名、主机名；
- API token、GitHub token、密码。

## 安装包里有什么

- 运行时源码（`lib/`）；
- **BGE-small-zh-v1.5** 的 int8 ONNX 模型（约 23MB）与 tokenizer；
- vendored `transformers.js` + `onnxruntime-web`（WASM）运行库（约 12MB）；
- 文档、测试、`tools/memctl.mjs`、可选的 7 维排序权重；
- 图标、locale、`cordis.patch.yml`。

## 模型与训练数据

- 正式版用公开的 **BAAI/bge-small-zh-v1.5**（MIT）预训练权重；没有用用户记忆训练。
- 从零训练的 49,920,000 参数 CBOW 词向量是实验产物，训练语料为公开中文语料 + 通用合成句，**未随正式包发布**；训练实验记录在 `docs/模型说明.md`。
- 训练语料、用户数据库、真实记忆都不在安装包里。
- 语义别名表是通用词表，不含个人信息。

## 运行时

- 文件/图片附件由用户主动通过 `memory_save.attachments` 指定路径；插件读取后按库的加密层数加密，存入本机 SQLite 的 attachments 表。
- `memory_attachment` 解密写回本地路径，路径由调用者指定或落在导出目录；不会上传。
- 附件不参与云端/远端解析；图片内容不 OCR。

- 数据保存在本地 SQLite；插件不联网、不调远端模型、不上传记忆。
- 语义编码在本地 WASM 中完成，模型文件随包提供。
- 敏感信息检查只是模式匹配，不是安全边界。
- 导出 JSON / Markdown 是明文；灰文是密文但依赖 key。

## 发布身份

- commit 使用 GitHub noreply 身份，不公开个人邮箱。
- Release 附件只有源码/文档/模型/运行库，不包含数据库或 key。
