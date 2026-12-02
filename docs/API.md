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
| `read` | 读取目录、知识点、掌握度、复习任务、统计，导出 |
| `write` | 创建/修改目录和知识点，添加卡片，提交复习结果，导入（合并） |
| `delete` | 删除目录、知识点、卡片 |

修改设置、管理令牌、查看操作日志、完整恢复（覆盖）只能在应用界面中进行。所有写操作、令牌的所有访问以及被拒绝的越权尝试都会记入操作日志。

错误响应格式：

```json
{ "error": "参数校验失败", "details": [{ "path": "title", "message": "标题不能为空" }] }
```

状态码：`400` 参数错误，`401` 未认证，`403` 权限不足，`404` 不存在，`502` AI 服务错误。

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
- 响应包含创建的知识点及 `similar`（高度相似的已有知识点，供参考）。

卡片 `type`：`qa` 问答、`cloze` 填空、`formula` 公式回忆、`proof` 证明推导、`mistake` 错题、`free` 自由回忆、`ai` AI 测验。`prompt` / `answer` 中可使用占位符 `{{kp.title}}`、`{{kp.content}}`、`{{kp.formula}}`、`{{kp.proof}}`、`{{kp.examples}}`、`{{kp.pitfalls}}`。

### 其他接口

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/knowledge/bulk` | `{ "items": [知识点, ...], "skip_duplicates": true }`，最多 500 个；返回每项结果 |
| GET | `/knowledge` | 搜索：`q`（空格分隔多个关键词）、`directory_id`（`none` 表示未归类）、`include_sub`（默认 true）、`tag`、`favorite`、`template`、`sort`（`updated`/`created`/`title`/`importance`）、`limit`、`offset` |
| GET | `/knowledge/:id` | 完整内容、卡片（含记忆状态）、标签、关联与反向链接、复习历史、遗忘曲线 |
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
| POST | `/knowledge/:id/cards` | `{ "type": "qa", "prompt": "...", "answer": "..." }` |
| PATCH | `/cards/:id` | 修改内容；`{ "suspended": true }` 暂停；`{ "reset": true }` 重置记忆状态 |
| DELETE | `/cards/:id` | 需要 `delete` 权限 |

## 复习

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/review/plan?directory_id=&tag=` | 今日计划：`done`（今日已完成）、`counts`、`estimated_minutes`、`exam`、`queue`（按优先级排序的卡片） |
| POST | `/review/session` | 自定义复习：`{ "directory_id"?, "tag"?, "kp_id"?, "mode": "all" \| "due" \| "weak" \| "new", "limit": 50 }` |
| GET | `/review/cards/:id` | 复习用的卡片：`prompt_rendered`、`answer_rendered`、知识点内容、记忆状态、四个评分的预计间隔 `preview` |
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
| GET | `/stats/dashboard` | 概况 + 90 天历史 + 30 天预测 + 各目录掌握度 + 薄弱知识点 |
| GET | `/stats/weak?limit=20` | 最容易遗忘的知识点 |

## 导入导出

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/export/json?reviews=false` | 完整备份；`reviews=false` 只导出知识内容 |
| GET | `/export/markdown` | Markdown（每个知识点带 frontmatter） |
| GET | `/export/reviews.csv` | 复习记录 |
| POST | `/import/json` | `{ "data": 备份内容, "replace": false }`（合并导入；`replace: true` 仅限应用界面） |
| POST | `/import/markdown` | `{ "files": [{ "name": "a.md", "content": "..." }], "default_directory": "数学" }` |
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
