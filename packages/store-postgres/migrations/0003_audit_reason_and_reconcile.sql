-- 0003_audit_reason_and_reconcile.sql —— §16.1 / §16.2 / §16.3
--
-- **不要改 0001 / 0002**：它们已经执行过，checksum 必须保持不变。
--
-- 三件事：
--   1. `audit_events` 增加 `reason_code` 与 `reason_detail`（§16.2）。两列都可空，
--      这样旧代码仍然能写入——"先迁移、再升级代码"。
--   2. `state` 的 CHECK 放宽，加入 `resolved_executed`（§16.3）。向后兼容：
--      旧代码遇到这个未知状态会 fail-closed（见 runtime 的 fail-closed 补丁）。
--   3. `purge_expired` 换成带默认保留天数参数的版本，删除条件改成
--      `GREATEST(COALESCE(retention_until, occurred_at + N), occurred_at + N) < now()`：
--      契约值与组织默认值**都**过期才删（§16.1）。
--      参数变了，必须 DROP 旧版本再建新版本（CREATE OR REPLACE 改不了签名）。
--
-- 全部语句都是幂等的：重复执行不会报错（执行器本身也只在首次应用时跑）。

-- ---- 1. reason_code / reason_detail ----

ALTER TABLE {{schema}}.audit_events
  ADD COLUMN IF NOT EXISTS reason_code   text,
  ADD COLUMN IF NOT EXISTS reason_detail text;

-- CHECK 用 DO 块保护：ADD CONSTRAINT 没有 IF NOT EXISTS
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = '{{schema}}' AND t.relname = 'audit_events'
       AND c.conname = 'audit_events_reason_code_format'
  ) THEN
    ALTER TABLE {{schema}}.audit_events
      ADD CONSTRAINT audit_events_reason_code_format
      CHECK (reason_code IS NULL OR reason_code ~ '^[A-Z][A-Z0-9_]*$');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = '{{schema}}' AND t.relname = 'audit_events'
       AND c.conname = 'audit_events_reason_detail_length'
  ) THEN
    ALTER TABLE {{schema}}.audit_events
      ADD CONSTRAINT audit_events_reason_detail_length
      CHECK (reason_detail IS NULL OR length(reason_detail) <= 500);
  END IF;
END $$;

COMMENT ON COLUMN {{schema}}.audit_events.reason_code IS
  '机器可读的原因码，取值见 runtime 的 AUDIT_REASON_CODES';
COMMENT ON COLUMN {{schema}}.audit_events.reason_detail IS
  '供人读的原因说明，不放原始入参；最长 500 字符';

-- reason 列保留但标为废弃：按两次发布的规则，下一个大版本删除
COMMENT ON COLUMN {{schema}}.audit_events.reason IS
  '【已废弃】= reason_detail ?? reason_code，为兼容旧读方保留到下一个大版本';

-- ---- 2. state 增加 resolved_executed ----

-- 旧约束名是 PostgreSQL 自动生成的（idempotency_records_state_check）。
-- 先按"任何引用了 state 的 CHECK"删掉，再建一条新的，避免依赖自动命名。
DO $$
DECLARE
  existing record;
BEGIN
  FOR existing IN
    SELECT c.conname
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = '{{schema}}' AND t.relname = 'idempotency_records'
       AND c.contype = 'c'
       AND pg_get_constraintdef(c.oid) LIKE '%state%'
  LOOP
    EXECUTE format('ALTER TABLE {{schema}}.idempotency_records DROP CONSTRAINT %I', existing.conname);
  END LOOP;

  ALTER TABLE {{schema}}.idempotency_records
    ADD CONSTRAINT idempotency_records_state_check
    CHECK (state IN ('in_progress', 'succeeded', 'uncertain', 'resolved_executed'));
END $$;

-- ---- 3. purge_expired(integer) ----

-- 签名变了，旧的无参版本必须删掉，否则会留下一个"永远删不干净"的旧函数。
-- 顺序很重要：DROP 旧的 → 建新签名的 → 再 REVOKE。
-- 反过来会在函数还不存在时 REVOKE，直接报 "function ... does not exist"。
DROP FUNCTION IF EXISTS {{schema}}.purge_expired();

CREATE OR REPLACE FUNCTION {{schema}}.purge_expired(p_default_retention_days integer DEFAULT 180)
RETURNS TABLE (audit_deleted bigint, idempotency_deleted bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  audit_count    bigint;
  idem_count     bigint;
  uncertain_kept bigint;
BEGIN
  IF p_default_retention_days IS NULL OR p_default_retention_days <= 0 THEN
    -- 参数非法就拒绝执行：清理是不可逆的，宁可不删
    RAISE EXCEPTION 'purge_expired: 默认保留天数必须是正整数，收到 %', p_default_retention_days;
  END IF;

  -- 保留期取"契约值"与"组织默认值"的较长者：审计删早了补不回来（§16）。
  DELETE FROM {{schema}}.audit_events
   WHERE GREATEST(
           COALESCE(retention_until, occurred_at + make_interval(days => p_default_retention_days)),
           occurred_at + make_interval(days => p_default_retention_days)
         ) < now();
  GET DIAGNOSTICS audit_count = ROW_COUNT;

  -- 幂等记录：uncertain 一律保留（人工核对之前不再执行），
  -- resolved_executed 按 succeeded 的规则随过期时间清理（§16.3）。
  DELETE FROM {{schema}}.idempotency_records
   WHERE expires_at < now() AND state <> 'uncertain';
  GET DIAGNOSTICS idem_count = ROW_COUNT;

  SELECT count(*) INTO uncertain_kept
    FROM {{schema}}.idempotency_records
   WHERE expires_at < now() AND state = 'uncertain';
  IF uncertain_kept > 0 THEN
    RAISE WARNING 'portico: % 条 uncertain 幂等记录已过期但保留，待人工核对', uncertain_kept;
  END IF;

  audit_deleted := audit_count;
  idempotency_deleted := idem_count;
  RETURN NEXT;
END $$;

-- 建完再撤 PUBLIC：PostgreSQL 新建函数默认把 EXECUTE 给 PUBLIC
REVOKE EXECUTE ON FUNCTION {{schema}}.purge_expired(integer) FROM PUBLIC;
