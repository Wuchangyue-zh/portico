"""erp.order.search 翻页游标。

翻页本身不难，难的是不让游标变成一条新的越权通道。这里每条断言对应一种
"看起来只是翻页"、实际上会破坏数据隔离或结果一致性的用法：

    - 换人用别人的游标
    - 翻到一半换查询条件，把两次不同查询的结果拼在一起
    - 篡改或伪造游标
"""

from __future__ import annotations

import pytest

from portico_poc.errors import ValidationError
from portico_poc.gateway import LocalGateway

from .conftest import NOV_RANGE


def _walk(gateway: LocalGateway, actor, params: dict, page_size: int) -> tuple[list[dict], list[dict]]:
    """逐页取完，返回 (全部行, 每页的原始 payload)。设上限防止游标实现出错时死循环。"""
    rows: list[dict] = []
    pages: list[dict] = []
    cursor = None
    for _ in range(50):
        call = {**params, "page_size": page_size}
        if cursor is not None:
            call["cursor"] = cursor
        payload = dict(gateway.invoke(actor, "erp.order.search", call).result)
        pages.append(payload)
        rows.extend(payload["rows"])
        cursor = payload["next_cursor"]
        if cursor is None:
            return rows, pages
    pytest.fail("翻页超过 50 页仍未结束，游标没有向前推进")


def test_paging_returns_every_row_exactly_once(gateway: LocalGateway, actor_south):
    """小页长逐页取完，结果必须与一次性取全完全一致：不漏、不重、顺序稳定。"""
    full = gateway.invoke(actor_south, "erp.order.search", {**NOV_RANGE, "page_size": 100}).result
    assert full["next_cursor"] is None, "测试数据应能一页取全，否则基准本身不可信"

    rows, pages = _walk(gateway, actor_south, NOV_RANGE, page_size=7)

    ids = [r["order_id"] for r in rows]
    assert len(ids) == len(set(ids)), "翻页出现重复行"
    assert ids == [r["order_id"] for r in full["rows"]], "翻页结果与一次性取全不一致"
    assert len(pages) > 1, "页长 7 时应当产生多页，否则没有测到翻页"
    assert {p["total"] for p in pages} == {full["total"]}, "total 必须是范围内总数，不随页变化"
    assert {r["region"] for r in rows} == {"south-china"}, "翻页过程中不得出现范围外数据"


def test_exact_fit_last_page_has_no_cursor(gateway: LocalGateway, actor_south):
    """总数恰好等于页长时不应返回指向空页的游标。"""
    total = gateway.invoke(actor_south, "erp.order.search", {**NOV_RANGE, "page_size": 100}).result["total"]
    payload = gateway.invoke(actor_south, "erp.order.search", {**NOV_RANGE, "page_size": total}).result
    assert len(payload["rows"]) == total
    assert payload["next_cursor"] is None


def test_page_size_may_change_between_pages(gateway: LocalGateway, actor_south):
    """page_size 不参与绑定：keyset 游标与页长无关，改页长不应被拒。"""
    first = gateway.invoke(actor_south, "erp.order.search", {**NOV_RANGE, "page_size": 5}).result
    second = gateway.invoke(
        actor_south, "erp.order.search", {**NOV_RANGE, "page_size": 9, "cursor": first["next_cursor"]}
    ).result
    first_ids = {r["order_id"] for r in first["rows"]}
    assert first_ids.isdisjoint({r["order_id"] for r in second["rows"]})
    assert len(second["rows"]) == 9


def test_cursor_cannot_be_used_by_another_employee(gateway: LocalGateway, actor_south, actor_north):
    """华北销售拿到华南销售的游标：必须拒绝，而不是"接着翻"自己的数据或别人的数据。"""
    cursor = gateway.invoke(actor_south, "erp.order.search", {**NOV_RANGE, "page_size": 5}).result["next_cursor"]
    assert cursor is not None

    with pytest.raises(ValidationError):
        gateway.invoke(actor_north, "erp.order.search", {**NOV_RANGE, "page_size": 5, "cursor": cursor})


@pytest.mark.parametrize(
    "changed",
    [
        {"start_date": "2026-11-02"},
        {"end_date": "2026-11-21"},
        {"status": "paid"},
        {"region": "south-china"},
    ],
    ids=["start_date", "end_date", "status", "region"],
)
def test_cursor_is_bound_to_query_conditions(gateway: LocalGateway, actor_south, changed: dict):
    """翻到一半换条件，会把两次不同查询的结果拼在一起，并让 total 失去意义。

    region 这一条尤其要注意：从"不传 region"改成"传自己有权的 region"，
    看起来没变，但查询语义已经不同，同样必须从第一页重查。
    """
    cursor = gateway.invoke(actor_south, "erp.order.search", {**NOV_RANGE, "page_size": 5}).result["next_cursor"]

    with pytest.raises(ValidationError):
        gateway.invoke(
            actor_south, "erp.order.search", {**NOV_RANGE, **changed, "page_size": 5, "cursor": cursor}
        )


def test_tampered_cursor_is_rejected(gateway: LocalGateway, actor_south):
    cursor = gateway.invoke(actor_south, "erp.order.search", {**NOV_RANGE, "page_size": 5}).result["next_cursor"]
    body, sig = cursor.split(".")
    flipped = ("A" if body[0] != "A" else "B") + body[1:]

    for forged in (f"{flipped}.{sig}", f"{body}.{'A' * len(sig)}"):
        with pytest.raises(ValidationError):
            gateway.invoke(actor_south, "erp.order.search", {**NOV_RANGE, "page_size": 5, "cursor": forged})


def test_cursor_signed_by_another_instance_is_rejected(gateway: LocalGateway, actor_south, registry):
    """密钥不同的实例签出的游标不被接受：说明签名真的在起作用，而不是格式对就放行。"""
    from portico_poc.adapters.base import AdapterRegistry
    from portico_poc.adapters.mock_crm import MockCrmAdapter
    from portico_poc.adapters.mock_erp import MockErpAdapter
    from portico_poc.gateway import Auditor

    other_adapters = AdapterRegistry()
    other_adapters.register(MockErpAdapter(cursor_key=b"another-instance-key"))
    other_adapters.register(MockCrmAdapter())
    other = LocalGateway(registry, other_adapters, Auditor())

    foreign = other.invoke(actor_south, "erp.order.search", {**NOV_RANGE, "page_size": 5}).result["next_cursor"]

    with pytest.raises(ValidationError):
        gateway.invoke(actor_south, "erp.order.search", {**NOV_RANGE, "page_size": 5, "cursor": foreign})


def test_malformed_cursor_is_rejected_by_schema(gateway: LocalGateway, actor_south, erp):
    """格式都不对的游标在入参校验阶段就被拦下，根本不会到达适配器。"""
    before = erp.upstream_calls
    with pytest.raises(ValidationError):
        gateway.invoke(actor_south, "erp.order.search", {**NOV_RANGE, "cursor": "not a cursor!"})
    assert erp.upstream_calls == before


def test_rejected_cursor_is_audited(gateway: LocalGateway, actor_south, actor_north):
    """被拒的游标要留痕：有人拿别人的游标来试，正是审计要发现的事。"""
    cursor = gateway.invoke(actor_south, "erp.order.search", {**NOV_RANGE, "page_size": 5}).result["next_cursor"]

    with pytest.raises(ValidationError):
        gateway.invoke(actor_north, "erp.order.search", {**NOV_RANGE, "page_size": 5, "cursor": cursor})

    last = gateway.auditor.events[-1]
    assert last.actor_id == actor_north.subject_id
    assert last.capability_id == "erp.order.search"
    assert last.result_status == "failed"
    assert last.reason == "VALIDATION_ERROR"
