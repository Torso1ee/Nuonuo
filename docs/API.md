# REST API 参考

基础地址：`http://127.0.0.1:5170/api/v1`（知识记忆应用运行时可用）

## 认证与权限

所有请求都需要请求头：

```http
Authorization: Bearer kb_xxxxxxxx
```

令牌在应用的 **设置 → 开放接口** 中创建，权限分为：

| 权限 | 允许的操作 |
|---|---|
| `read` | 读取目录、知识点、知识图谱、掌握度、复习任务、统计，导出 |
| `write` | 创建/修改目录和知识点，添加卡片，建立和修改关系，处理关系建议，提交复习结果，导入（合并） |
| `delete` | 删除目录、知识点、卡片、关系 |

修改设置、管理令牌、查看操作日志、完整恢复（覆盖）只能在应用界面中进行。所有写操作、令牌的所有访问以及被拒绝的越权尝试都会记入操作日志。

错误响应格式：

```json
{ "error": "参数校验失败", "details": [{ "path": "title", "message": "标题不能为空" }] }
```

状态码：`400` 参数错误，`401` 未认证，`403` 权限不足，`404` 不存在，`409` 冲突（关系已被他人修改、等价关系已存在等），`502` AI 服务错误。

## 目录

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/directories` | 目录树：`{ roots: [{ id, name, count, children: [...] }], unfiled }` |
| GET | `/directories/flat` | 平铺列表，含完整路径 `path` |
| GET | `/directories/resolve?path=数学/概率论&create=true` | 按路径查找目录（忽略大小写与空格）；`create=true` 时自动创建缺失层级（需 `write`） |
| GET | `/directories/suggest?q=概率` | 按名称相似度推荐目录 |
| POST | `/directories` | `{ "name": "极限", "parent_id": 2 }` 或 `{ "path": "数学/高等数学/极限" }` |
| PATCH | `/directories/:id` | `{ "name"?, "parent_id"?, "sort_order"? }` |
| POST | `/directories/:id/move` | `{ "target_id": 5, "position": "before" \| "after" \| "inside" }` |
| DELETE | `/directories/:id?mode=move` | `mode=move`（默认）把知识点移到上级目录；`mode=delete` 连同知识点删除 |

## 知识点

### 创建

`POST /knowledge`

```json
{
  "title": "超几何分布",
  "directory_path": "数学/概率论/概率分布",
  "template": "formula",
  "content": "从含有 $M$ 件次品的 $N$ 件产品中不放回地任取 $n$ 件……",
  "formula": "$$E(X)=\\frac{nM}{N}$$",
  "proof": "……",
  "examples": "……",
  "pitfalls": "……",
  "notes": "……",
  "tags": ["离散分布"],
  "difficulty": 3,
  "importance": 4,
  "source": "概率论教材第二章",
  "links": [12],
  "cards": [
    { "type": "formula", "prompt": "写出 $X\\sim H(N,M,n)$ 的期望", "answer": "$$E(X)=\\frac{nM}{N}$$" },
    { "type": "cloze", "prompt": "超几何分布适用于{{不放回}}抽样", "answer": "" }
  ]
}
```

- 目录用 `directory_id` 或 `directory_path` 指定；`directory_path` 默认自动创建缺失的层级（`"create_directories": false` 可关闭）。
- `template`：`general` 通用、`concept` 概念、`theorem` 数学定理、`formula` 公式、`vocabulary` 英语单词、`programming` 编程知识、`mistake` 错题。
- 不提供 `cards` 时按模板自动生成卡片；`"auto_cards": false` 则不生成。
- `difficulty`、`importance` 取 1–5。
- `links`：要关联的知识点 id，会为每个 id 建立一条 `related_to` 关系。修改知识点时 `links` **只添加、不移除**；移除或使用其他类型请用[关系接口](#知识图谱)。
- 响应包含创建的知识点及 `similar`（高度相似的已有知识点，供参考）。

卡片 `type`：`qa` 问答、`cloze` 填空、`formula` 公式回忆、`proof` 证明推导、`mistake` 错题、`free` 自由回忆、`ai` AI 测验。`prompt` / `answer` 中可使用占位符 `{{kp.title}}`、`{{kp.content}}`、`{{kp.formula}}`、`{{kp.proof}}`、`{{kp.examples}}`、`{{kp.pitfalls}}`、`{{kp.notes}}`。`hint`（可选）为复习时可先查看的提示。

### 其他接口

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/knowledge/bulk` | `{ "items": [知识点, ...], "skip_duplicates": true }`，最多 500 个；返回每项结果 |
| GET | `/knowledge` | 搜索：`q`（空格分隔多个关键词）、`directory_id`（`none` 表示未归类）、`include_sub`（默认 true）、`tag`、`favorite`、`template`、`sort`（`updated`/`created`/`title`/`importance`）、`limit`、`offset` |
| GET | `/knowledge/:id` | 完整内容、卡片（含记忆状态）、标签、关系 `relationships`（含 `direction`、`other_id`、`other_title`；`links` / `backlinks` 为其简化形式）、复习历史、遗忘曲线 |
| PATCH | `/knowledge/:id` | 只传需要修改的字段 |
| DELETE | `/knowledge/:id` | 需要 `delete` 权限 |
| POST | `/knowledge/:id/favorite` | 切换收藏，或 `{ "favorite": true }` |
| POST | `/knowledge/move` | `{ "ids": [1, 2], "directory_id": 5 }` |
| POST | `/knowledge/similar` | 重复检测：`{ "title": "...", "content": "...", "threshold": 0.35 }` |
| GET | `/knowledge/:id/mastery` | 掌握度、掌握等级、每张卡片的记忆状态 |
| GET | `/tags` | 所有标签及使用次数 |

### 卡片

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/knowledge/:id/cards` | `{ "type": "qa", "prompt": "...", "answer": "...", "hint": "..." }` |
| GET | `/cards/:id` | 卡片内容与记忆状态 |
| PATCH | `/cards/:id` | 修改内容；`{ "suspended": true }` 暂停；`{ "reset": true }` 重置记忆状态 |
| DELETE | `/cards/:id` | 需要 `delete` 权限 |

## 知识图谱

关系（边）连接两个知识点：`source_id` —`type`→ `target_id`，读作"源 <类型名称> 目标"，例如 `排列组合 prerequisite_of 超几何分布`。

内置类型：`prerequisite_of` 前置于、`derived_from` 推导自、`generalizes` 推广了、`special_case_of` 特例于、`applies_to` 应用于、`example_of` 例证、`part_of` 属于、`contrasts_with` 对比（对称）、`related_to` 相关（对称）。

### 查询

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/graph` | 分页返回 `nodes`、`edges`、`total_nodes`、`next_cursor`。筛选：`directory_id`、`include_sub`、`tag`、`types`（逗号分隔）、`levels`（掌握等级）、`review_status`（`due`/`new`/`reviewed`/`none`）、`limit`（默认 200，最多 500）、`cursor`；`include_suggestions=true` 另外返回待确认建议 |
| GET | `/graph/neighbors/:id` | 局部图谱：`depth`（1–5）、`types`、`direction`（`outgoing`/`incoming`/`both`）、`expand`（另外展开这些知识点的相邻知识点）、`limit` |
| GET | `/graph/paths?source_id=&target_id=` | 两个知识点之间的路径：`types`、`directed`、`depth`、`limit` |
| GET | `/graph/prerequisites/:id` | 全部前置知识与 `suggested_order`；存在循环时为 `null`，并在 `warnings` 中说明 |
| POST | `/graph/review-candidates` | 图谱范围内的复习卡片（只需 `read`）：`{ "item_id": 3, "scope": "item" \| "prerequisites" \| "neighborhood", "depth"?, "types"?, "mode"?, "order": "default" \| "prerequisite", "respect_limits": true, "limit": 50 }`。评分用 `/review/cards/:id` 提交 |
| GET | `/graph/stats` | 关系数、关联覆盖率、孤立知识点、主题、薄弱的前置知识、前置循环 |
| GET | `/graph/revision` | 数据版本；变化时说明知识库已被修改，可用于轮询 |

### 关系

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/graph/relationships` | `item_id`、`types`、`direction`、`provenance`、`cursor`、`limit` |
| GET | `/graph/relationships/:id` | 单条关系，含 `version` |
| POST | `/graph/relationships` | 建立关系。等价关系已存在时返回它（`status: "existing"`），不会重复创建或覆盖 |
| POST | `/graph/relationships/batch` | `{ "relationships": [...] }`，最多 500 条，逐条返回结果；带 `id` 和 `expected_version` 的条目为修改 |
| PATCH | `/graph/relationships/:id` | 只传需要修改的字段，必须带 `expected_version` |
| DELETE | `/graph/relationships/:id?expected_version=1` | 需要 `delete` 权限；不影响两端的知识点和复习记录 |
| GET / POST | `/graph/types` | 列出或创建类型：`{ "key": "proved_by", "label": "证明于", "inverse_label": "用于证明", "symmetric": false }` |
| DELETE | `/graph/types/:key` | 删除自定义类型，需要 `delete` 权限 |

```json
{
  "source_id": 2,
  "target_id": 1,
  "type": "prerequisite_of",
  "explanation": "超几何分布的概率由组合数计算",
  "evidence": "教材第二章",
  "idempotency_key": "import-2024-001"
}
```

- `expected_version` 与当前 `version` 不一致时返回 `409`，`details` 为关系的当前内容；重新读取后再修改。
- `idempotency_key`（可选，用于建立和批量接口）：7 天内以相同的键重试同一请求，返回第一次的结果，不会重复执行。
- 加上 `"as_suggestion": true` 则保存为待确认建议，而不是正式关系。
- 前置关系形成循环时仍会保存，并在 `warnings` 中报告。

### 关系建议

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/graph/suggestions` | `item_id`、`status`（`pending` 默认、`accepted`、`rejected`）、`cursor`、`limit` |
| POST | `/graph/suggestions/generate` | `{ "item_ids": [1, 2], "limit": 10, "min_confidence": 0.3 }`，按规则匹配，最多 50 个知识点；`"use_ai": true` 使用设置中的 AI 服务，最多 5 个 |
| POST | `/graph/suggestions/:id/review` | `{ "decision": "accept" \| "edit" \| "reject" }`，`accept` 和 `edit` 可同时修改类型、方向和说明 |
| POST | `/graph/suggestions/review` | 批量处理：`{ "ids": [1, 2], "decision": "accept" \| "reject" }` |

## 方法与辨析

| 接口 | 权限 | 对应 MCP 工具 |
|---|---|---|
| GET /training | read | `search_training_items` |
| POST /training | write | `create_training_item` |
| PUT /training/{id} | write | `replace_training_item` |
| DELETE /training/{id} | delete | `delete_training_item` |
| GET /training/queue | read | `get_training_queue` |
| POST /training/submit | read + write | `submit_training` |
| POST /training/examples | write | 仅 REST，原子导入高数示例 |

列表支持 `kind`、`q`、`kp_id`、`question_id` 和 `limit`，返回 `items` 与 `total`。关联对象在 `knowledge_points` 和 `questions` 中。MCP 默认最多返回 30 条。创建与替换返回条目编号。PUT 为全量替换，类型不可更改，省略关联数组将清空原关联。同一类型下标题唯一。

方法示例（编号换成已有知识点和题目编号）

```json
{
  "kind": "method", "title": "夹逼准则",
  "cues": "有界振荡因子乘无穷小",
  "explanation": "取绝对值，找趋于零的上界。",
  "pitfalls": "先检查振荡因子是否有界。",
  "kp_ids": [1], "question_ids": [2]
}
```

辨析命题示例

```json
{
  "kind": "claim", "title": "连续函数一定可导。",
  "truth": false, "explanation": "$f(x)=|x|$ 在零点连续但不可导。",
  "kp_ids": [], "question_ids": []
}
```

训练队列返回 `questions`、`claims`、`methods`、`history` 和 `stats`。识别题和自由回忆共享题目的 `last_correct`，未练习为 null。历史包含答案，展示练习时需隐藏。

| mode | id 指向 | 额外作答字段 |
|---|---|---|
| choice | 原题 | method_id，已关联的任一方法均判对 |
| recall | 原题 | note 写思路，self_correct 传布尔自评 |
| judgment | 命题 | truth 传布尔判断，note 可写证明或反例 |

可选 `seconds` 为 0–86400 的整数，`skip: true` 跳过并按未答对计。提交返回本次记录，含题干、回答、解析快照及 `correct`（0 或 1）。删除题目或命题时相应训练记录级联删除。合并备份时关联编号自动重映射，同名条目加导入后缀。

## 复习

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/review/plan?directory_id=&tag=` | 今日计划（`include_sub=false` 时不含子目录；`extra=true` 忽略每日上限，返回接下来的一组，最多 50 张）：`done`（今日已完成）、`counts`、`estimated_minutes`、`exam`、`queue`（按优先级排序的卡片） |
| POST | `/review/session` | 自定义复习：`{ "directory_id"?, "include_sub"?, "tag"?, "kp_id"?, "mode": "all" \| "due" \| "weak" \| "new", "limit": 50 }` |
| GET | `/review/cards/:id` | 复习用的卡片：`prompt_rendered`、`answer_rendered`、`hint_rendered`、知识点内容、记忆状态、四个评分的预计间隔 `preview` |
| POST | `/review/cards/:id` | 提交评分：`{ "rating": 3, "duration_ms": 12000 }` |
| POST | `/review/submit` | 批量提交：`{ "results": [{ "card_id": 1, "rating": 4 }] }` |
| GET | `/review/forecast?days=30` | 未来每日到期卡片数量 |

评分：`1` 完全忘记，`2` 回忆困难，`3` 正常回忆，`4` 轻松掌握。

## AI 测验（需在设置中配置 AI）

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/ai/quiz` | `{ "card_id": 1 }` → `{ question, reference_answer }` |
| POST | `/ai/evaluate` | `{ card_id, question, reference_answer, answer }` → `{ score, suggested_rating, feedback }` |

## 统计

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/stats/overview` | 总数、今日进度、估计保持率、掌握率、掌握度分布、连续天数 |
| GET | `/stats/dashboard` | 概况 + 90 天历史 + 30 天预测 + 各目录掌握度 + 薄弱知识点 + 知识网络 `graph` |
| GET | `/stats/weak?limit=20` | 最容易遗忘的知识点 |

## 导入导出

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/export/json?reviews=false` | 完整备份；`reviews=false` 只导出知识内容 |
| GET | `/export/markdown` | Markdown（每个知识点带 frontmatter） |
| GET | `/export/reviews.csv` | 复习记录 |
| POST | `/import/json` | `{ "data": 备份内容, "replace": false }`（合并导入；`replace: true` 仅限应用界面，保留原有 id）。包含关系与建议；无法恢复的关系在 `unresolved` 中列出 |
| POST | `/import/markdown` | `{ "files": [{ "name": "a.md", "content": "..." }], "default_directory": "数学" }`；"关联知识点"一节按标题恢复为关系，找不到的在 `unresolved` 中列出 |
| POST | `/uploads` | `multipart/form-data`，字段 `file`（图片）→ `{ url }` |

## 示例

```bash
TOKEN=kb_xxxxxxxx
API=http://127.0.0.1:5170/api/v1

# 查看目录
curl -H "Authorization: Bearer $TOKEN" $API/directories

# 保存知识点
curl -X POST $API/knowledge \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"title":"泊松分布","directory_path":"数学/概率论/概率分布","template":"formula","formula":"$$P(X=k)=\\frac{\\lambda^k e^{-\\lambda}}{k!}$$"}'

# 获取今日复习任务并提交一张卡片的结果
curl -H "Authorization: Bearer $TOKEN" $API/review/plan
curl -X POST $API/review/cards/12 -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d '{"rating":3}'
```
