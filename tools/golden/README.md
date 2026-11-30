# 黄金向量（Golden vectors）

这里存的是「TS 版翻页游标必须与 Python 参考实现逐字节一致」这条断言的**期望值与其来源**。

`poc/` 已在迁移第 6 步删除，参考实现保留在附注 tag `poc-python-final` 上（指向 `653dc86`）。
本目录的作用是：把"期望值从哪来"写成可执行的脚本，而不是一句注释。

## 文件

| 文件 | 作用 |
|---|---|
| `generate.py` | 从 tag 上读出 `mock_erp.py` 的**原文**并执行，重算 4 条向量 |
| `expected.json` | 期望值（由 `generate.py` 生成，不要手改） |

`generate.py` 不安装、也不 import `portico_poc` 包：它只把原文里的两条相对导入
（`..errors` 与 `.base`）换成桩，游标签名、绑定摘要、规范化 JSON、base64url
全部跑的是 tag 上的原码。

## 复现

在**仓库根目录**执行（需要完整 git 历史，才能读到 tag）：

```bash
python tools/golden/generate.py > /tmp/recomputed.json
diff -u tools/golden/expected.json /tmp/recomputed.json
```

`diff` 无输出即一致。

也可以先检出 tag 再指向文件（CI 的 `golden-vectors` job 就是这么做的）：

```bash
git worktree add ../poc-final poc-python-final
python tools/golden/generate.py \
  --mock-erp ../poc-final/poc/src/portico_poc/adapters/mock_erp.py > /tmp/recomputed.json
diff -u tools/golden/expected.json /tmp/recomputed.json
git worktree remove ../poc-final
```

## 4 条向量

固定的输入：`cursor_key = "portico-golden-cursor-key-33bytes"`（字面量 33 字节）、
actor `U-1001` / `org-demo`、查询区间 `2026-11-01`～`2026-11-22`、页长 5。

| 名称 | 覆盖点 |
|---|---|
| `south_only_page5` | 最基础的翻页游标：单区域、无过滤 |
| `status_paid_page5` | 查询条件参与游标绑定（`status=paid`） |
| `bmp_regions_page5` | 多区域 + 非 ASCII 区域名（华东、中区）：码点排序与 `ensure_ascii=False` |
| `astral_regions_page5` | 增补平面字符（U+FF5E 与 U+1F600）：**区分**码点序与 UTF-16 码元序 |

最后一条是关键：BMP 范围内两种排序完全一致，只有增补平面字符能把
"默认 `sort()`"与"按码点排序"区分开。

## 与 TS 测试的关系

- `examples/mock-legacy/test/golden_vectors.test.ts` 读本目录的 `expected.json`，
  用 TS 版适配器重算 4 条向量并逐字段比对——以后改向量只需维护一份数据。
- `examples/mock-legacy/test/erp_pagination.test.ts` 里的游标常量也来自同一份文件。

## CI

`.github/workflows/ci.yml` 的 `golden-vectors` job **只在手动触发**
（`workflow_dispatch`）时运行：检出 tag → 重算 → 与 `expected.json` 做 `diff`。

tag 的内容永远不变，所以每次 push 都重跑它不会产生新信息；它只在两件事发生后需要跑：
改动了 `generate.py` 或 `expected.json`，或者要确认期望值仍然来自那个 tag。
