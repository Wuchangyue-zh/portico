-- 0004_purge_strict.sql —— §17 的必修项（M-3、M-4）与 B-1 的数据层兜底
--
-- **不要改 0001–0003**：它们已经执行过，checksum 必须保持不变。
--
-- 四件事：
--   1. M-4：`purge_expired(integer)` 去掉 DEFAULT。无参调用必须失败，而不是
--      静默用 180 天——组织把保留期配得比 180 更长时，旧式调度会提前删审计。
--      参数为 NULL 或不在 1–3650 范围内时 RAISE EXCEPTION。
--   2. M-3：`purge_expired` 不再删除过期的 `in_progress`。崩溃后留下的这类记录
--      和 uncertain 一样只能人工处理（`db:uncertain list/check` 本来就会列出它们）；
--      删掉它等于允许同一个键再执行一次。
--   3. B-1 数据层兜底：把已有 `resolved_executed` 记录的 `locked_until` 推到
--      `expires_at`。旧代码读到这个状态会映射成 in_progress；只要 locked_until
--      在未来，它就会返回有界的 IdempotencyConflict，不会进入递归。
--   4. M-6：把 resolve 需要的权限授予 portico_maint（若该角色存在）。
--      开发库里没有这些角色，用 DO 块按角色是否存在决定是否执行。

-- ---- 1 + 2：新签名的 purge_expired ----

-- 签名要变（去 DEFAULT 不算签名变化，但要重建函数体），先 DROP 再建。
-- 顺序：DROP 旧的 → 建新的 → REVOKE PUBLIC。
DROP FUNCTION IF EXISTS {{schema}}.purge_expired(integer);
DROP FUNCTION IF EXISTS {{schema}}.purge_expired();

CREATE OR REPLACE FUNCTION {{schema}}.purge_expired(p_default_retention_days integer)
RETURNS TABLE (audit_deleted bigint, idempotency_deleted bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  audit_count    bigint;
  idem_count     bigint;
  uncertain_kept bigint;
  stuck_kept     bigint;
BEGIN
  -- M-4：没有默认值，也不接受越界值。清理不可逆，参数说不清就什么也不删。
  IF p_default_retention_days IS NULL
     OR p_default_retention_days < 1
     OR p_default_retention_days > 3650 THEN
    RAISE EXCEPTION
      'purge_expired: 保留天数必须是 1–3650 的整数，收到 %',
      p_default_retention_days;
  END IF;

  -- 保留期取"契约值"与"组织默认值"的较长者：审计删早了补不回来（§16）。
  DELETE FROM {{schema}}.audit_events
   WHERE GREATEST(
           COALESCE(retention_until, occurred_at + make_interval(days => p_default_retention_days)),
           occurred_at + make_interval(days => p_default_retention_days)
         ) < now();
  GET DIAGNOSTICS audit_count = ROW_COUNT;

  -- M-3：只删 succeeded 与 resolved_executed。
  --   - uncertain：不知道上游有没有生效，删了等于允许同一个键再执行一次；
  --   - in_progress：可能是"适配器执行后、收尾之前崩溃"，同样结果未知。
  -- 两者都留给 `pnpm db:uncertain` 人工处理，自动清理不碰。
  DELETE FROM {{schema}}.idempotency_records
   WHERE expires_at < now() AND state IN ('succeeded', 'resolved_executed');
  GET DIAGNOSTICS idem_count = ROW_COUNT;

  SELECT count(*) INTO uncertain_kept
    FROM {{schema}}.idempotency_records
   WHERE expires_at < now() AND state = 'uncertain';
  IF uncertain_kept > 0 THEN
    RAISE WARNING 'portico: % 条 uncertain 幂等记录已过期但保留，待人工核对', uncertain_kept;
  END IF;

  SELECT count(*) INTO stuck_kept
    FROM {{schema}}.idempotency_records
   WHERE expires_at < now() AND state = 'in_progress';
  IF stuck_kept > 0 THEN
    RAISE WARNING 'portico: % 条 in_progress 幂等记录已过期但保留，待人工核对', stuck_kept;
  END IF;

  audit_deleted := audit_count;
  idempotency_deleted := idem_count;
  RETURN NEXT;
END $$;

REVOKE EXECUTE ON FUNCTION {{schema}}.purge_expired(integer) FROM PUBLIC;

-- ---- 3：B-1 数据层兜底 ----

-- 已有的 resolved_executed 记录（如果有）把 locked_until 推到 expires_at。
-- 对没有这类记录的库是空操作。
UPDATE {{schema}}.idempotency_records
   SET locked_until = GREATEST(locked_until, expires_at)
 WHERE state = 'resolved_executed';

-- ---- 4：M-6 给 portico_maint 补 resolve 所需的权限 ----

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'portico_maint') THEN
    EXECUTE format('GRANT SELECT, UPDATE, DELETE ON %I.idempotency_records TO portico_maint', '{{schema}}');
    EXECUTE format('GRANT SELECT, INSERT ON %I.audit_events TO portico_maint', '{{schema}}');
  END IF;
END $$;
