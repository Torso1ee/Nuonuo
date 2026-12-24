# 知识记忆 · 智能知识记忆与复习系统

[![CI](https://github.com/Torso1ee/Nuonuo/actions/workflows/ci.yml/badge.svg)](https://github.com/Torso1ee/Nuonuo/actions/workflows/ci.yml) [![Release](https://img.shields.io/github/v/release/Torso1ee/Nuonuo?include_prereleases)](https://github.com/Torso1ee/Nuonuo/releases/latest)

一个面向长期学习的个人知识管理**桌面应用**：用多级目录组织知识点，把每个知识点拆成独立调度的复习卡片，通过主动回忆和 FSRS 间隔重复算法安排复习，并通过 REST API 与 MCP 服务器让外部 AI 工具（Codex、Claude、Cursor 等）直接把知识存进来。

> 学习 → AI 辅助整理 → 知识入库 → 主动回忆 → 智能复习 → 长期记忆

- **后端**：Rust（axum + SQLite），FSRS-6 调度算法（与 ts-fsrs 逐步对照验证）
- **桌面外壳**：Tauri 2（使用系统自带的 WebView2，安装包小、内存占用低）
- **界面**：React，内嵌在程序中；无需浏览器，也无需安装 Node.js

## 安装与使用

从 [Releases](https://github.com/Torso1ee/Nuonuo/releases/latest) 下载 `Nuonuo_<版本>_x64-setup.exe` 并运行（也可下载免安装版 `_portable.exe`），安装后从开始菜单或桌面打开"Nuonuo"。

- 关闭窗口时应用最小化到**系统托盘**，复习提醒照常工作；在托盘图标上右键选择"退出"才会完全关闭。
- 同一时间只运行一个实例，再次打开会切换到已有窗口。
- 数据保存在 `%APPDATA%\com.nuonuo.knowledge\data\`（`knowledge.db` 数据库、`uploads\` 图片、`backups\` 备份）。

### 从旧版（Node.js）迁移

数据库格式完全相同。退出应用后，把旧版项目中的 `data\knowledge.db`（以及 `data\uploads\` 文件夹）复制到 `%APPDATA%\com.nuonuo.knowledge\data\`，覆盖新建的文件即可。也可以在旧版中导出"完整备份（JSON）"，再在新版"设置 → 数据管理"中恢复。

## 开发

需要：Rust（stable，MSVC 工具链）、Visual Studio C++ 生成工具、Node.js 20+（仅用于构建界面与测试）、WebView2（Windows 11 自带）。

```bash
npm install
npm run dev         # 开发模式：Tauri 窗口 + Vite 热更新
npm run app:build   # 生成发布版与安装包（src-tauri/target/release/bundle/nsis/）
npm test            # Rust 单元测试 + 接口与 MCP 端到端测试
```

### 持续集成与发布

- 每次推送到 `main` 或提交 Pull Request，GitHub Actions 会在 Windows 上构建并运行全部测试（`.github/workflows/ci.yml`）。
- 发布新版本：

  ```bash
  npm run release 0.3.0      # 同步修改各处版本号，提交并打标签 v0.3.0
  git push --follow-tags     # 推送后自动测试、构建安装包并发布到 GitHub Releases
  ```

  标签带连字符（如 `v0.3.0-beta.1`）时发布为预发布版本。

无界面模式（只运行 HTTP 服务，用于测试或自动化）：

```bash
nuonuo.exe --server     # 环境变量：KB_DATA_DIR、KB_PORT、KB_OWNER_TOKEN
```

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `KB_PORT` | `5170` | 内置服务端口（MCP 和外部工具通过它访问） |
| `KB_HOST` | `127.0.0.1` | 监听地址（默认仅本机可访问） |
| `KB_DATA_DIR` | `%APPDATA%\com.nuonuo.knowledge\data` | 数据目录 |
| `KB_NO_SEED` | — | 设置后首次启动不创建示例数据 |

## 功能

### 知识点与复习卡片

- **知识点**是知识的结构化单元：标题、详细说明、公式、证明/推导、典型例题、易错点、目录、标签、难度、重要程度、笔记、来源，以及与其他知识点的关系。
- **复习卡片**从知识点派生，一个知识点可以有多张卡片，**每张卡片有独立的记忆状态、复习历史和下次复习时间**。例如"超几何分布"可以拆成定义、期望、方差、适用条件、推导五张卡片——记住了期望，就不必因为方差难记而反复复习期望。
- 卡片中可用 `{{kp.content}}`、`{{kp.formula}}` 等占位符引用知识点的最新内容。
- 卡片可以填写提示，复习时先看提示再看答案。
- 内置模板：通用、概念、数学定理、公式、英语单词、编程知识、错题。

### 编辑与组织

Markdown 编辑与实时预览；LaTeX 公式（行内 `$...$`、独立 `$$...$$`，也兼容 `\(...\)`、`\[...\]`）；表格、代码高亮；粘贴或拖入图片。无限层级目录树，支持拖拽排序与移动；全文搜索；新建时自动检测相似知识点。

### 知识图谱

- 默认打开「知识地图」。展开章节或搜索标题、目录和标签，点击知识点进入局部关联，右上角可打开全局图谱。章节掌握度为有启用卡片的知识点掌握度均值，未学计零，无卡片不参与。
- 「薄弱知识」优先列出有关联待重做题目的知识点，再列出已学且掌握度低于 75% 的知识点。可以连续重做关联错题，或连同前置知识一起专项复习。地图上的快捷复习不受每日配额限制，最多一次 50 张。
- 单条新增知识点时自动在本机查找最多 3 条关联建议。用章节旁的「找关联」或顶部「关系建议」批量匹配。可选择本机匹配或配置 AI 后使用批量分析。AI 分析会向配置的服务发送知识点内容及候选摘要，可能产生费用。可用「易混淆」关系标注容易弄错的适用条件。

- 知识点之间可以建立**有类型、有方向**的关系：前置于、推导自、推广了、特例于、应用于、例证、属于、对比、相关，也可以自定义类型；每条关系可附说明与依据，不受目录限制。
- 图谱页面：全局、按目录或以某个知识点为中心查看；搜索定位、缩放、拖动、按目录折叠、逐步展开相邻知识点；按关系类型、标签、掌握等级、复习状态筛选；另有列表视图。颜色表示掌握等级，形状表示知识点类别，橙点表示有到期卡片。
- 发现关联：根据正文提及、标签和文字相似度（或已配置的 AI 服务）提出建议。**建议以虚线显示，接受后才成为正式关系**，可逐条修改或批量处理。
- 学习路径与专项复习：按前置关系给出建议学习顺序，并可复习某个知识点、它的全部前置知识或相邻知识点。前置关系形成循环时会提示。
- 外部 AI 工具修改图谱后，打开的图谱页面会在几秒内自动更新。

### 方法与辨析（v0.5.0）

1. 在「题库与错题」打开一道题，点击「关联解题方法或辨析命题」。可以新建方法，也可以选择已有方法并保存关联。从知识点详情也可以进入相同页面。旧题的解题方法笔记会预填到新方法的步骤里，保存前可自行调整。
2. 方法包含识别特征、适用条件、解题步骤、典型变式和易错点。一道题可关联多种有效方法。辨析命题需要指定真假，并给出证明、反例或正确表述。两类条目都支持 Markdown、公式、图片和多项关联。
3. 在「方法与辨析 → 开始训练」选择题型识别、自由回忆或判断辨析。首次使用时可在空库点击「导入高数示例」，添加 3 道题、3 种方法及 4 个命题。遇到同名条目会整体回滚。
4. 识别题从已关联的方法中随机选一种，其他选项从未关联的方法中抽取。判分依据是已保存的关联，若还有可行解法，请补充到原题。自由回忆先写思路再看步骤自评。判断辨析只自动核对真假，证明与反例供自行对照。
5. 默认每题目标 15 秒，超时仍可继续。支持只练上次未答对的题、重练本轮错题，查看各模式累计正确率、平均耗时与最近 50 次记录。快速训练与完整作答、FSRS 卡片独立。删除原题会删除它的识别和回忆记录，删除命题会删除相应判断记录。

完整 JSON 备份包含方法、辨析命题、双向关联与训练历史。仅内容导出不带作答历史，图片文件需单独备份 uploads 目录。

可以请已连接的 AI 这样处理一道错题：

> 先搜索已有的题目、知识点和解题方法，避免重复。保存这道题，关联相应方法，写明识别特征和不适用情形。把我混淆的条件整理成一道判断题并附反例。不要代替我提交训练成绩。

### 主动回忆与智能复习

- 问答、填空、公式回忆、证明推导、错题重做、自由回忆、AI 测验七种复习方式；复习后按 **1 完全忘记 / 2 回忆困难 / 3 正常回忆 / 4 轻松掌握** 评分（快捷键：`空格` 显示答案，`1`–`4` 评分）。
- FSRS-6 为每张卡片估计难度、稳定性与记忆保持率；可按重要程度调整目标保持率。
- 每日计划：逾期和即将遗忘的优先；每日复习数、新卡片数、学习时长上限；超出部分自动顺延，完成计划或达到上限后也可以继续复习；考试模式；系统通知提醒；按目录/标签或自定义范围复习；未来 30 天复习量预测。

### 学习统计

今日进度、估计记忆保持率、掌握率、连续学习天数、掌握度分布、复习次数与时长趋势、回忆成功率趋势、复习量预测、各目录掌握度、容易遗忘的知识点、每个知识点的个人遗忘曲线，以及知识网络的关联覆盖率、孤立知识点、薄弱的前置知识和各主题掌握度。

### 数据管理

完整备份与恢复（JSON，包含关系与建议）、仅导出知识内容、Markdown 导入导出（保留知识点之间的关系）、复习记录导出 CSV、数据库文件备份。导出时使用系统"另存为"对话框。

## 连接 AI 工具（MCP）

打开 **设置 → 开放接口 → 连接 AI 工具**，在 Codex / Claude Code / Claude Desktop / Cursor 旁点击"连接"，然后重启该工具即可。无需复制令牌或地址：

- 应用把配置写入对应工具的配置文件（修改前自动备份为 `.bak`），配置只有一行命令：`nuonuo.exe --mcp`。
- `--mcp` 模式自动从应用数据目录读取当前端口和本机连接令牌（只有读取与写入权限，不能删除）。
- 知识记忆没有运行时，AI 工具第一次调用会自动在托盘中启动它。
- 可随时关闭"允许本机 AI 工具自动连接"，本机连接令牌随即撤销。

其他支持 MCP 的工具，手动配置也只需要命令本身，例如 Codex（`~/.codex/config.toml`）：

```toml
[mcp_servers.knowledge-base]
command = 'C:\Users\<用户名>\AppData\Local\Nuonuo\nuonuo.exe'
args = ["--mcp"]
```

从其他电脑或脚本访问时，在"访问令牌"中创建令牌，并设置环境变量 `KB_API_URL` 与 `KB_API_TOKEN`。

之后就可以在学习时对 AI 说：

> 把超几何分布的定义、期望和方差整理成一个知识点，保存到 数学 / 概率论 / 概率分布。

MCP 工具：`list_directories`、`create_directory`、`update_directory`、`search_knowledge`、`get_knowledge_point`、`create_knowledge_point`、`create_knowledge_points_bulk`、`update_knowledge_point`、`add_review_card`、`get_review_card`、`update_review_card`、`delete_review_card`、`find_similar_knowledge`、`get_mastery`、`get_daily_review`、`submit_review`、`delete_knowledge_point`。

知识图谱工具：`get_knowledge_graph`、`get_knowledge_neighbors`、`list_knowledge_relationships`、`get_knowledge_relationship`、`create_knowledge_relationship`、`update_knowledge_relationship`、`delete_knowledge_relationship`、`batch_upsert_knowledge_relationships`、`suggest_knowledge_relationships`、`list_relationship_suggestions`、`review_relationship_suggestion`、`find_knowledge_paths`、`get_prerequisite_chain`、`get_graph_review_candidates`、`list_relationship_types`、`create_relationship_type`。

REST API 说明见 [docs/API.md](docs/API.md)。

## 项目结构

```text
src-tauri/                Rust 后端与桌面外壳
  src/main.rs             入口：默认启动桌面应用；--mcp 运行 MCP 服务器；--server 无界面模式
  src/lib.rs              Tauri 窗口、托盘、单实例、提醒、另存为对话框
  src/server.rs           HTTP 服务：REST API、认证与操作日志、内嵌界面
  src/mcp.rs              MCP 服务器（stdio JSON-RPC；自动读取本机连接、自动启动应用）
  src/clients.rs          一键写入 Codex / Claude / Cursor 的 MCP 配置
  src/paths.rs            数据目录与本机连接信息（runtime.json、mcp-token）
  src/fsrs.rs             FSRS-6 算法（移植自 ts-fsrs 5.4.2）
  src/scheduler.rs        重要程度、考试模式、复习记录、掌握度
  src/questions.rs        题库、作答历史和重做安排
  src/training.rs         方法、辨析命题和训练判分
  src/knowledge.rs        知识点、卡片、标签、搜索、重复检测
  src/graph.rs            知识图谱：关系、邻域、路径、前置链、图谱复习与统计
  src/suggestions.rs      关系建议：规则匹配、AI 发现、确认与拒绝
  src/directories.rs      目录树、路径解析、拖拽移动
  src/review.rs           每日计划、自定义复习、复习量预测
  src/stats.rs            学习统计
  src/backup.rs           备份、恢复、导入导出
  src/auth.rs             访问令牌、权限、操作日志
  src/ai.rs               AI 出题与评判（可选）
  src/math.rs             数学公式分隔符规范化
  tests/fsrs_reference.json  ts-fsrs 生成的 FSRS 参考数据
web/src/                  界面（React + Vite）
test/                     接口与 MCP 端到端测试（启动 Rust 后端的无界面模式）
```

## 安全说明

- 内置服务只监听 `127.0.0.1`。应用窗口使用每次启动随机生成的所有者令牌，并校验来源地址与 Host（防止恶意网页通过 DNS 重绑定访问）；其他访问都必须携带访问令牌。
- 外部令牌分读取 / 写入 / 删除三级权限；修改设置、管理令牌、完整恢复仅允许在应用界面中进行；所有写操作和越权尝试都记入操作日志。
- 应用窗口只显示本机页面，外部链接在系统浏览器中打开。
- AI 服务的 API 密钥只保存在本机数据库中，不会通过接口返回，也不会包含在导出文件里。
