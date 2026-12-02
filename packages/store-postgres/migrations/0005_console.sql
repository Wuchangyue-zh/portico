-- 0005_console.sql —— Console 第一阶段（C1）：Console 角色、一次性登录链接、会话、Console 操作审计
--
-- 对应 docs/Portico-Console设计-2026-12-02.md §3 / §5 / §6 / §7。
-- **不要改 0001–0004**：它们已经执行过，checksum 必须保持不变。
--
-- 只新增表，不改已有的表。员工、组、权限矩阵等 C2 的表不在这里。

-- Console 自己的角色。只能用服务器上的命令行授予（设计 §3），Console 页面上没有入口。
CREATE TABLE {{schema}}.console_roles (
  org_id      text        NOT NULL,
  subject_id  text        NOT NULL,
  role        text        NOT NULL CHECK (role IN ('admin', 'auditor', 'operator')),
  granted_at  timestamptz NOT NULL,
  granted_by  text        NOT NULL,
  PRIMARY KEY (org_id, subject_id, role)
);

-- 一次性登录链接（设计 §6 过渡方案）。库里只存 sha256，原文只出现在命令行输出里。
CREATE TABLE {{schema}}.console_login_tokens (
  token_hash  text        PRIMARY KEY CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  org_id      text        NOT NULL,
  subject_id  text        NOT NULL,
  created_at  timestamptz NOT NULL,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  CHECK (expires_at > created_at)
);

CREATE INDEX console_login_tokens_expiry ON {{schema}}.console_login_tokens (expires_at);

-- 会话：cookie 里放随机 ID，库里只存它的 sha256；CSRF 令牌同样只存 sha256。
CREATE TABLE {{schema}}.console_sessions (
  session_hash     text        PRIMARY KEY CHECK (session_hash ~ '^[0-9a-f]{64}$'),
  org_id           text        NOT NULL,
  subject_id       text        NOT NULL,
  csrf_token_hash  text        NOT NULL CHECK (csrf_token_hash ~ '^[0-9a-f]{64}$'),
  created_at       timestamptz NOT NULL,
  last_seen_at     timestamptz NOT NULL,
  expires_at       timestamptz NOT NULL,
  CHECK (expires_at > created_at)
);

CREATE INDEX console_sessions_expiry ON {{schema}}.console_sessions (expires_at);

-- Console 自身的操作审计（设计 §5.1）：只能追加。
-- 不复用 audit_events：那张表记录的是员工调用能力，字段语义不同。
CREATE TABLE {{schema}}.admin_events (
  event_id          text        PRIMARY KEY,
  occurred_at       timestamptz NOT NULL,
  org_id            text        NOT NULL,
  admin_subject_id  text        NOT NULL,                 -- 命令行操作记为 'cli'
  action            text        NOT NULL CHECK (action ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$'),
  target            text,
  detail            jsonb       NOT NULL DEFAULT '{}'::jsonb,
  trace_id          text        NOT NULL
);

CREATE INDEX admin_events_org_time ON {{schema}}.admin_events (org_id, occurred_at DESC);

CREATE FUNCTION {{schema}}.admin_events_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'admin_events 只能追加';
END $$;

-- 与 audit_events 不同，这里连 DELETE 也挡：C1 还没有 admin_events 的保留期清理，
-- 清理函数在后续阶段单独加（设计 §5.1：默认保留 3 年）。
CREATE TRIGGER admin_events_no_update BEFORE UPDATE OR DELETE ON {{schema}}.admin_events
  FOR EACH ROW EXECUTE FUNCTION {{schema}}.admin_events_immutable();

-- 生产环境的 Console 连接角色（若已按 roles.sql 建好）：
--   审计只读；Console 表可读写；admin_events 只能追加。
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'portico_console') THEN
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO portico_console', '{{schema}}');
    EXECUTE format('GRANT SELECT ON %I.audit_events TO portico_console', '{{schema}}');
    EXECUTE format('GRANT SELECT ON %I.schema_migrations TO portico_console', '{{schema}}');
    EXECUTE format('GRANT SELECT ON %I.console_roles TO portico_console', '{{schema}}');
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I.console_login_tokens TO portico_console', '{{schema}}');
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I.console_sessions TO portico_console', '{{schema}}');
    EXECUTE format('GRANT SELECT, INSERT ON %I.admin_events TO portico_console', '{{schema}}');
  END IF;
END $$;
