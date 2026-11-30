-- 0001_init.sql —— 审计与幂等的第一版 schema
--
-- 对应 docs/Portico-持久化设计-2026-11-30.md §4。
--
-- {{schema}} 由迁移执行器替换成目标 schema 名（默认 portico，测试用 portico_test_<随机>）。
-- 执行器只接受 ^[a-z_][a-z0-9_]*$ 的 schema 名，因此这里可以安全地做字符串替换。
--
-- 本文件由执行器在**单个事务**里执行（设计 §7）。不要在这里写 BEGIN/COMMIT。

-- 迁移记录。执行器在跑第一个迁移之前也会用同样的 DDL 引导一次（IF NOT EXISTS），
-- 所以这里重复一遍是幂等的：单独拿出 0001 手工执行时也能自洽。
CREATE TABLE IF NOT EXISTS {{schema}}.schema_migrations (
  version     integer     PRIMARY KEY,
  name        text        NOT NULL,
  checksum    text        NOT NULL,          -- 迁移文件的 sha256；已应用的文件被改动时拒绝执行
  applied_at  timestamptz NOT NULL DEFAULT now()
);

-- 审计事件：只能追加
CREATE TABLE {{schema}}.audit_events (
  event_id            text        PRIMARY KEY,                 -- evt_xxx，由应用生成
  occurred_at         timestamptz NOT NULL,
  org_id              text        NOT NULL,
  actor_id            text        NOT NULL,
  capability_id       text        NOT NULL,
  capability_version  text,
  operation           text        NOT NULL,                    -- invoke / discover
  phase               text        NOT NULL CHECK (phase IN ('attempt', 'outcome')),
  resource_id         text,                                    -- 脱敏后的资源标识
  decision            text        NOT NULL CHECK (decision IN ('allow', 'deny')),
  reason              text        NOT NULL,
  trace_id            text        NOT NULL,
  result_status       text        NOT NULL CHECK (result_status IN ('pending', 'succeeded', 'failed', 'rejected')),
  latency_ms          integer     NOT NULL DEFAULT 0 CHECK (latency_ms >= 0),
  retention_until     timestamptz                              -- 按契约 audit_policy.retention_days 计算；NULL 表示沿用组织策略
);

CREATE INDEX audit_events_org_time   ON {{schema}}.audit_events (org_id, occurred_at DESC);
CREATE INDEX audit_events_trace      ON {{schema}}.audit_events (trace_id);
CREATE INDEX audit_events_actor_time ON {{schema}}.audit_events (org_id, actor_id, occurred_at DESC);
CREATE INDEX audit_events_retention  ON {{schema}}.audit_events (retention_until) WHERE retention_until IS NOT NULL;

-- 禁止修改；删除只能由清理函数按保留期执行。
-- 注意：超级用户仍然可以手动禁用触发器，所以开发库里它挡的是代码 bug，不是人为篡改；
-- 真正的防篡改依赖生产环境的角色分离（设计 §6）。
CREATE FUNCTION {{schema}}.audit_events_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_events 只能追加';
END $$;

CREATE TRIGGER audit_events_no_update BEFORE UPDATE ON {{schema}}.audit_events
  FOR EACH ROW EXECUTE FUNCTION {{schema}}.audit_events_immutable();

-- 幂等记录：按调用人隔离
CREATE TABLE {{schema}}.idempotency_records (
  org_id           text        NOT NULL,
  actor_id         text        NOT NULL,
  capability_id    text        NOT NULL,
  idempotency_key  text        NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 200),
  request_digest   text        NOT NULL,                       -- canonicalDigest(effective_params)
  state            text        NOT NULL CHECK (state IN ('in_progress', 'succeeded', 'uncertain')),
  response         jsonb,                                      -- 只在 succeeded 时保存
  trace_id         text        NOT NULL,                       -- 首次执行的 trace
  created_at       timestamptz NOT NULL DEFAULT now(),
  locked_until     timestamptz NOT NULL,                       -- 执行租约；超时后视为 uncertain
  expires_at       timestamptz NOT NULL,                       -- 保留期，默认 24 小时
  PRIMARY KEY (org_id, actor_id, capability_id, idempotency_key)
);

CREATE INDEX idempotency_records_expiry ON {{schema}}.idempotency_records (expires_at);

-- 清理函数：按保留期删审计，按过期时间删幂等记录。
-- SECURITY DEFINER 让 portico_maint 这类"只能清理"的角色不必拿到表的 DELETE 权限（设计 §6）。
CREATE FUNCTION {{schema}}.purge_expired() RETURNS TABLE (audit_deleted bigint, idempotency_deleted bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  audit_count bigint;
  idem_count  bigint;
BEGIN
  DELETE FROM {{schema}}.audit_events WHERE retention_until IS NOT NULL AND retention_until < now();
  GET DIAGNOSTICS audit_count = ROW_COUNT;

  DELETE FROM {{schema}}.idempotency_records WHERE expires_at < now();
  GET DIAGNOSTICS idem_count = ROW_COUNT;

  audit_deleted := audit_count;
  idempotency_deleted := idem_count;
  RETURN NEXT;
END $$;
