-- 0002_purge_hardening.sql —— 清理函数的第 7 轮修复（§14 第 5 条）
--
-- **不要改 0001**：它已经执行过，checksum 必须保持不变。所有改动都放这里。
--
-- 两件事：
--   1. 撤销 PUBLIC 对 purge_expired() 的执行权限。PostgreSQL 新建函数默认把
--      EXECUTE 授予 PUBLIC，于是任何对该 schema 有 USAGE 的角色都能以函数属主
--      的身份执行清理——"只有 portico_maint 能清理"的设计目标没有落地。
--   2. purge_expired() **不再删除 uncertain 记录**。原来的实现按 expires_at 删，
--      24 小时后 uncertain 记录消失，同一个幂等键就能再执行一次，正好违背
--      "人工核对之前不再执行"的意图（§14 第 5 条）。
--
-- 用 CREATE OR REPLACE 而不是 DROP + CREATE：函数的返回值与参数没变，
-- 替换即可；已有授权（EXECUTE 给 maint）在 REVOKE 之后会由 roles.sql 重新授予。

REVOKE EXECUTE ON FUNCTION {{schema}}.purge_expired() FROM PUBLIC;

CREATE OR REPLACE FUNCTION {{schema}}.purge_expired()
RETURNS TABLE (audit_deleted bigint, idempotency_deleted bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  audit_count        bigint;
  idem_count         bigint;
  uncertain_kept     bigint;
BEGIN
  DELETE FROM {{schema}}.audit_events
   WHERE retention_until IS NOT NULL AND retention_until < now();
  GET DIAGNOSTICS audit_count = ROW_COUNT;

  -- 只删已经过期、且**不是** uncertain 的记录。
  -- uncertain 意味着"不知道上游有没有生效"，必须留到人工核对；删掉它等于
  -- 允许同一个键再执行一次。
  DELETE FROM {{schema}}.idempotency_records
   WHERE expires_at < now() AND state <> 'uncertain';
  GET DIAGNOSTICS idem_count = ROW_COUNT;

  SELECT count(*) INTO uncertain_kept
    FROM {{schema}}.idempotency_records
   WHERE expires_at < now() AND state = 'uncertain';
  IF uncertain_kept > 0 THEN
    -- 让运维在日志里看见"有记录等人工核对"，而不是悄悄消失
    RAISE WARNING 'portico: % 条 uncertain 幂等记录已过期但保留，待人工核对', uncertain_kept;
  END IF;

  audit_deleted := audit_count;
  idempotency_deleted := idem_count;
  RETURN NEXT;
END $$;

-- REVOKE 之后再显式声明一次属主外的授权归属：这个函数只该由运维角色执行。
-- 生产环境由 sql/roles.sql 授予 portico_maint；开发环境用超级用户，不受影响。
