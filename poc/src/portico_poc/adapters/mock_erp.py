"""Mock ERP 适配器 —— 模拟"源系统只有服务账号、没有用户级委托"的典型遗留系统。

这正是 Obot OpenAPI Runtime 撑不住的那类场景：它能把 REST 接口包装成工具，
但没法把"谁在调用"带到 ERP 里。所以适配器必须自己承担业务鉴权，契约里
actor_propagation.mode 因此写成 service_account_with_actor_validation。

这里刻意做成两层过滤：
    第一层（网关 policy）算出 ctx.data_scope
    第二层（本文件）用 ctx.data_scope 再过滤一次
不是冗余——第一层可能被改错，第二层是最后一道防线，且它离数据最近。

翻页游标的设计约束：
    - keyset 游标：记录上一页最后一行的 (order_date, order_id)，按稳定排序向后取，
      不用 offset——源数据在翻页期间新增或删除时，offset 会漏行或重复。
    - 游标**不携带任何权限信息**。每一页的数据范围都由当次 ctx 重新计算，
      所以即使游标被伪造，最多也只能改变"从哪一行开始"，不可能扩大可见范围。
    - 游标与"调用人 + 数据范围 + 查询条件"绑定并做 HMAC 签名。换人、换条件、
      权限范围变化或被篡改，一律按 VALIDATION_ERROR 拒绝，要求从第一页重查——
      这样 total 与已取到的行始终对应同一个查询，不会把两次不同查询的结果拼在一起。
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
from datetime import date, timedelta
from typing import Any, Iterable

from ..errors import Forbidden, ValidationError
from .base import ExecutionContext

_MAX_SPAN_DAYS = 90

# 不参与游标绑定的参数：cursor 本身，以及允许翻页途中调整的 page_size
_UNBOUND_PARAMS = frozenset({"cursor", "page_size"})

# 篡改、换人、换条件统一用同一句话，不向调用方透露具体是哪一项不匹配
_CURSOR_ERROR = "游标无效或与本次查询条件不匹配；请去掉 cursor 从第一页重新查询"


def _b64e(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _b64d(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def _build_orders() -> list[dict[str, Any]]:
    """固定种子生成订单，保证测试可复现。三个区域，其中一个无人有权限。"""
    regions = ["south-china", "north-china", "overseas"]
    statuses = ["paid", "shipped", "created", "cancelled"]
    orders: list[dict[str, Any]] = []
    base_day = date(2026, 11, 1)

    for i in range(90):
        region = regions[i % len(regions)]
        orders.append(
            {
                "order_id": f"ORD-{1000 + i:04d}",
                "order_date": (base_day + timedelta(days=i % 21)).isoformat(),
                "region": region,
                "customer_id": f"C-{2000 + i:04d}",
                "amount_cny": round(1200.0 + (i * 137) % 8800, 2),
                "status": statuses[i % len(statuses)],
                "owner": f"U-{1001 + (i % 3)}",
            }
        )
    return orders


class MockErpAdapter:
    ref = "adapter://erp/rest-v2"

    def __init__(self, *, cursor_key: bytes | None = None) -> None:
        """cursor_key 用于签名翻页游标。

        缺省为进程内随机密钥：进程重启后旧游标失效，调用方从第一页重查即可。
        多实例部署时所有实例必须共享同一把密钥（从机密存储加载），否则请求
        落到另一实例时游标会被判为无效。
        """
        self._orders = _build_orders()
        self.upstream_calls = 0
        self._cursor_key = cursor_key or os.urandom(32)

    def execute(self, ctx: ExecutionContext) -> dict[str, Any]:
        params = ctx.params
        self._check_business_rules(params)

        start = date.fromisoformat(params["start_date"])
        end = date.fromisoformat(params["end_date"])
        status_filter = params.get("status")
        page_size = int(params.get("page_size", 30))

        # ---- 第二层过滤：范围来自可信的 ctx，不来自 params ----
        allowed_regions = ctx.scoped("region")
        if not allowed_regions:
            # 适配器自己也 fail-closed，不指望网关一定记得检查
            raise Forbidden("适配器未能确定调用人的区域范围")

        # 若调用方显式指定了区域，只可能是网关已校验为子集；这里再交一次
        requested_region = params.get("region")
        if requested_region is not None and not ctx.within_scope("region", requested_region):
            raise Forbidden(f"区域 {requested_region} 不在调用人授权范围内")

        binding = self._binding(ctx, allowed_regions)
        after = self._decode_cursor(params.get("cursor"), binding)

        self.upstream_calls += 1

        rows = [
            o
            for o in self._orders
            if o["region"] in allowed_regions
            and (requested_region is None or o["region"] == requested_region)
            and start <= date.fromisoformat(o["order_date"]) <= end
            and (status_filter is None or o["status"] == status_filter)
        ]
        rows.sort(key=lambda o: (o["order_date"], o["order_id"]))
        total = len(rows)

        if after is not None:
            rows = [o for o in rows if (o["order_date"], o["order_id"]) > after]

        page = rows[:page_size]
        next_cursor = self._encode_cursor(page[-1], binding) if len(rows) > page_size else None

        return {
            "rows": page,
            "total": total,
            "amount_scope": "tax_included_cny",
            "next_cursor": next_cursor,
        }

    # ---- 翻页游标 ----

    def _binding(self, ctx: ExecutionContext, allowed_regions: Iterable[str]) -> str:
        """游标绑定的上下文指纹：谁在查、能看哪些区域、按什么条件查。"""
        query = {k: v for k, v in ctx.params.items() if k not in _UNBOUND_PARAMS}
        # 用适配器自己的 ref 做命名空间，而不是 ctx.contract：游标由本适配器签发和验证，
        # 不应依赖调用方是否传了契约对象（P04 的直连适配器用例就不传）。
        material = {
            "adapter": self.ref,
            "org": ctx.actor.org_id,
            "sub": ctx.actor.subject_id,
            "regions": sorted(allowed_regions),
            "query": query,
        }
        canonical = json.dumps(material, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
        return hashlib.sha256(canonical.encode("utf-8")).hexdigest()[:32]

    def _sign(self, body: str) -> str:
        return _b64e(hmac.new(self._cursor_key, body.encode("ascii"), hashlib.sha256).digest()[:16])

    def _encode_cursor(self, last_row: dict[str, Any], binding: str) -> str:
        payload = {"k": [last_row["order_date"], last_row["order_id"]], "b": binding}
        body = _b64e(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
        return f"{body}.{self._sign(body)}"

    def _decode_cursor(self, cursor: str | None, binding: str) -> tuple[str, str] | None:
        if cursor is None:
            return None
        try:
            body, sig = cursor.split(".")
            # 先验签再解析：未验签的内容一个字节都不信
            if not hmac.compare_digest(sig, self._sign(body)):
                raise ValueError("bad signature")
            data = json.loads(_b64d(body))
            if data["b"] != binding:
                raise ValueError("binding mismatch")
            order_date, order_id = data["k"]
            if not isinstance(order_date, str) or not isinstance(order_id, str):
                raise ValueError("bad key")
            return order_date, order_id
        except (ValueError, KeyError, TypeError):
            # 不带原始异常：避免把"是签名错还是条件变了"透露给调用方
            raise ValidationError(_CURSOR_ERROR, details={"field": "cursor"}) from None

    def _check_business_rules(self, params: dict[str, Any]) -> None:
        """业务规则校验。这些规则无法用 JSON Schema 表达，只能在这里做。"""
        try:
            start = date.fromisoformat(params["start_date"])
            end = date.fromisoformat(params["end_date"])
        except (KeyError, ValueError) as exc:
            raise ValidationError("日期格式应为 YYYY-MM-DD") from exc

        if end < start:
            raise ValidationError("end_date 不能早于 start_date")

        span = (end - start).days
        if span > _MAX_SPAN_DAYS:
            raise ValidationError(
                f"查询跨度 {span} 天超过上限 {_MAX_SPAN_DAYS} 天；请拆分区间或改用汇总能力"
            )
