#!/usr/bin/env python3
"""从冻结的 Python 参考实现重算黄金向量。

为什么有这个脚本
----------------
`poc/` 已在迁移第 6 步删除，但"TS 生成的游标与 Python 逐字节一致"这条断言不能
只靠一句注释。参考实现完整保留在附注 tag `poc-python-final` 上，本脚本从那里读出
`mock_erp.py` 的**原文**并执行，因此期望值可以被任何人重新算出来。

它不安装 poc 包、不 import `portico_poc`：只把原文里的两条相对导入换成桩，
其余逻辑（游标签名、绑定摘要、规范化 JSON、base64url）全部是 tag 上的原码。

用法
----
默认从 git 读源码（在当前仓库根目录执行）：

    python tools/golden/generate.py > /tmp/recomputed.json
    diff -u tools/golden/expected.json /tmp/recomputed.json

也可以直接给一份源码文件（CI 里先 `checkout` 了 tag，用这条更省事）：

    python tools/golden/generate.py --mock-erp ../poc-final/poc/src/portico_poc/adapters/mock_erp.py

退出码：0 表示输出成功；2 表示找不到源码。
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from dataclasses import dataclass, field
from typing import Any, Mapping

# 与 TS 侧测试使用的密钥一字不差。字面量 33 字节（名字如实标注）。
CURSOR_KEY = b"portico-golden-cursor-key-33bytes"

DEFAULT_REF = "poc-python-final"
DEFAULT_PATH = "poc/src/portico_poc/adapters/mock_erp.py"


# ---------------------------------------------------------------------------
# 桩：替换 tag 源码里的两条相对导入
# ---------------------------------------------------------------------------


class PorticoStubError(Exception):
    """对应 portico_poc.errors.PorticoError 的桩。"""


class Forbidden(PorticoStubError):
    pass


class ValidationError(PorticoStubError):
    pass


@dataclass(frozen=True)
class Actor:
    subject_id: str
    display_name: str
    org_id: str
    roles: frozenset[str]
    permissions: frozenset[str]
    scope: Mapping[str, frozenset[str]]

    def scope_of(self, dimension: str) -> frozenset[str]:
        return self.scope.get(dimension, frozenset())

    def has_permission(self, permission: str) -> bool:
        return permission in self.permissions


@dataclass(frozen=True)
class ExecutionContext:
    actor: Actor
    contract: Any
    params: Mapping[str, Any]
    data_scope: Mapping[str, frozenset[str]]
    idempotency_key: str | None
    trace_id: str
    deadline_ms: int

    def scoped(self, dimension: str) -> frozenset[str]:
        return self.data_scope.get(dimension, frozenset())

    def within_scope(self, dimension: str, value: str) -> bool:
        return value in self.scoped(dimension)


# ---------------------------------------------------------------------------
# 载入 tag 上的原文
# ---------------------------------------------------------------------------

_RELATIVE_IMPORTS = (
    "from ..errors import Forbidden, ValidationError",
    "from .base import ExecutionContext",
)


def read_source(mock_erp_path: str | None) -> str:
    if mock_erp_path is not None:
        with open(mock_erp_path, encoding="utf-8") as handle:
            return handle.read()

    result = subprocess.run(
        ["git", "show", f"{DEFAULT_REF}:{DEFAULT_PATH}"],
        capture_output=True,
        text=True,
    )
    if result.returncode != 0:
        print(
            f"无法读取 {DEFAULT_REF}:{DEFAULT_PATH}\n{result.stderr.strip()}",
            file=sys.stderr,
        )
        raise SystemExit(2)
    return result.stdout


def load_adapter_class(source: str) -> type:
    """执行 tag 上的原文，返回 MockErpAdapter。

    只剥掉两条相对导入（它们的名字由本文件的桩提供），其余源码原样执行。
    如果原文里还有别的相对导入，直接报错——不能悄悄跳过，否则重算出来的
    向量就不再是"原文跑出来的"了。
    """
    lines = source.splitlines()
    kept: list[str] = []
    for line in lines:
        if line.strip() in _RELATIVE_IMPORTS:
            continue
        if line.startswith("from .") or line.startswith("from .."):
            raise SystemExit(f"未预期的相对导入，请先更新桩：{line!r}")
        kept.append(line)

    namespace: dict[str, Any] = {
        "__name__": "portico_golden_mock_erp",
        "Forbidden": Forbidden,
        "ValidationError": ValidationError,
        "ExecutionContext": ExecutionContext,
    }
    exec(compile("\n".join(kept), "<mock_erp@tag>", "exec"), namespace)  # noqa: S102
    adapter = namespace.get("MockErpAdapter")
    if adapter is None:
        raise SystemExit("原文里没有 MockErpAdapter")
    return adapter


# ---------------------------------------------------------------------------
# 向量定义（与 TS 测试一一对应）
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class Vector:
    name: str
    description: str
    regions: frozenset[str]
    params: dict[str, Any]


VECTORS: tuple[Vector, ...] = (
    Vector(
        name="south_only_page5",
        description="只有华南区域，页长 5：最基础的翻页游标",
        regions=frozenset({"south-china"}),
        params={"start_date": "2026-11-01", "end_date": "2026-11-22", "page_size": 5},
    ),
    Vector(
        name="status_paid_page5",
        description="华南 + 状态过滤（status=paid），页长 5",
        regions=frozenset({"south-china"}),
        params={
            "start_date": "2026-11-01",
            "end_date": "2026-11-22",
            "page_size": 5,
            "status": "paid",
        },
    ),
    Vector(
        name="bmp_regions_page5",
        description="三个 BMP 区域（south-china/华东/中区），页长 5",
        regions=frozenset({"south-china", "华东", "中区"}),
        params={"start_date": "2026-11-01", "end_date": "2026-11-22", "page_size": 5},
    ),
    Vector(
        name="astral_regions_page5",
        description=(
            "含增补平面字符的区域（U+FF5E 与 U+1F600），页长 5。"
            "码点序与 UTF-16 码元序在这里不同，用来锁住排序实现"
        ),
        regions=frozenset({"south-china", "～", "\U0001F600"}),
        params={"start_date": "2026-11-01", "end_date": "2026-11-22", "page_size": 5},
    ),
)


def build_actor(vector: Vector) -> Actor:
    return Actor(
        subject_id="U-1001",
        display_name="华南销售",
        org_id="org-demo",
        roles=frozenset({"sales_south"}),
        permissions=frozenset({"erp.order.read"}),
        scope={"region": vector.regions},
    )


def run_vector(adapter_class: type, vector: Vector) -> dict[str, Any]:
    actor = build_actor(vector)
    context = ExecutionContext(
        actor=actor,
        contract=None,
        params=vector.params,
        data_scope={"region": vector.regions},
        idempotency_key=None,
        trace_id="trc_golden",
        deadline_ms=5000,
    )
    payload = adapter_class(cursor_key=CURSOR_KEY).execute(context)
    rows = payload["rows"]
    return {
        "name": vector.name,
        "description": vector.description,
        "cursor_key": CURSOR_KEY.decode("ascii"),
        "regions": sorted(vector.regions),
        "params": vector.params,
        "total": payload["total"],
        "row_count": len(rows),
        "last_order_id": rows[-1]["order_id"] if rows else None,
        "next_cursor": payload["next_cursor"],
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="从 tag 上的 Python 原文重算黄金向量")
    parser.add_argument(
        "--mock-erp",
        default=None,
        help=f"直接指定 mock_erp.py 路径；缺省用 git show {DEFAULT_REF}:{DEFAULT_PATH}",
    )
    args = parser.parse_args(argv)

    adapter_class = load_adapter_class(read_source(args.mock_erp))
    vectors = [run_vector(adapter_class, vector) for vector in VECTORS]

    document = {
        "generated_from": f"{DEFAULT_REF}:{DEFAULT_PATH}",
        "note": "由 tools/golden/generate.py 重算；不要手改，改向量定义后重跑。",
        "vectors": vectors,
    }
    # 紧凑但可读：键排序、固定缩进、不转义非 ASCII，diff 才稳定
    json.dump(document, sys.stdout, ensure_ascii=False, indent=2, sort_keys=True)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
