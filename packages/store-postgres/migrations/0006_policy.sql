-- 0006_policy.sql —— Console 第二阶段（C2）：员工、组、组权限与数据范围、能力停用名单
--
-- 对应 docs/Portico-Console设计-2026-12-02.md §5 / §5.2 / §5.3 / §5.4。
-- **不要改 0001–0005**：它们已经执行过，checksum 必须保持不变。
--
-- 设计要点：
--   - 员工（subjects）与平台账号（subject_accounts）分开：同一个工号可以有企业微信、钉钉各一个账号，
--     停用以工号为单位；
--   - 任何一张策略表有改动，触发器都会把 policy_revisions.revision 加 1。Runtime 与 im-bot
--     每 10 秒只查这一行，变了才整份重载。用触发器而不是让应用"记得加 1"：
--     手工改库、将来新增写入路径都不会漏；
--   - 每次通过 Console / 命令行改动后，应用另写一份 policy_snapshots，供对比与回滚。

CREATE TABLE {{schema}}.subjects (
  org_id        text        NOT NULL,
  subject_id    text        NOT NULL CHECK (subject_id ~ '^[A-Za-z0-9._@:-]{1,128}$'),
  display_name  text        NOT NULL CHECK (length(display_name) BETWEEN 1 AND 128),
  status        text        NOT NULL CHECK (status IN ('active', 'disabled')),
  created_at    timestamptz NOT NULL,
  updated_at    timestamptz NOT NULL,
  PRIMARY KEY (org_id, subject_id)
);

CREATE TABLE {{schema}}.subject_accounts (
  org_id            text        NOT NULL,
  platform          text        NOT NULL CHECK (platform IN ('wecom', 'dingtalk')),
  platform_user_id  text        NOT NULL CHECK (platform_user_id ~ '^[A-Za-z0-9._@-]{1,128}$'),
  subject_id        text        NOT NULL,
  created_at        timestamptz NOT NULL,
  PRIMARY KEY (org_id, platform, platform_user_id),
  FOREIGN KEY (org_id, subject_id) REFERENCES {{schema}}.subjects (org_id, subject_id) ON DELETE CASCADE
);

CREATE INDEX subject_accounts_subject ON {{schema}}.subject_accounts (org_id, subject_id);

CREATE TABLE {{schema}}.policy_groups (
  org_id       text        NOT NULL,
  group_name   text        NOT NULL CHECK (length(group_name) BETWEEN 1 AND 128 AND group_name = btrim(group_name)),
  description  text        NOT NULL DEFAULT '' CHECK (length(description) <= 500),
  created_at   timestamptz NOT NULL,
  PRIMARY KEY (org_id, group_name)
);

CREATE TABLE {{schema}}.group_members (
  org_id      text NOT NULL,
  group_name  text NOT NULL,
  subject_id  text NOT NULL,
  PRIMARY KEY (org_id, group_name, subject_id),
  FOREIGN KEY (org_id, group_name) REFERENCES {{schema}}.policy_groups (org_id, group_name) ON DELETE CASCADE,
  FOREIGN KEY (org_id, subject_id) REFERENCES {{schema}}.subjects (org_id, subject_id) ON DELETE CASCADE
);

CREATE TABLE {{schema}}.group_permissions (
  org_id      text NOT NULL,
  group_name  text NOT NULL,
  permission  text NOT NULL CHECK (permission ~ '^[A-Za-z0-9._:-]{1,128}$'),
  PRIMARY KEY (org_id, group_name, permission),
  FOREIGN KEY (org_id, group_name) REFERENCES {{schema}}.policy_groups (org_id, group_name) ON DELETE CASCADE
);

CREATE TABLE {{schema}}.group_scopes (
  org_id        text   NOT NULL,
  group_name    text   NOT NULL,
  dimension     text   NOT NULL CHECK (dimension ~ '^[a-z][a-z0-9_]{0,63}$'),
  scope_values  text[] NOT NULL CHECK (cardinality(scope_values) BETWEEN 1 AND 1000),
  PRIMARY KEY (org_id, group_name, dimension),
  FOREIGN KEY (org_id, group_name) REFERENCES {{schema}}.policy_groups (org_id, group_name) ON DELETE CASCADE
);

-- 能力停用名单：只能让能力"更少"（设计 §5.4），所以只有 disabled 一种状态
CREATE TABLE {{schema}}.capability_overrides (
  org_id         text        NOT NULL,
  capability_id  text        NOT NULL CHECK (capability_id ~ '^[a-z][a-z0-9_.-]{0,127}$'),
  state          text        NOT NULL CHECK (state = 'disabled'),
  reason         text        NOT NULL CHECK (length(reason) BETWEEN 1 AND 200),
  updated_by     text        NOT NULL,
  updated_at     timestamptz NOT NULL,
  PRIMARY KEY (org_id, capability_id)
);

CREATE TABLE {{schema}}.policy_revisions (
  org_id    text   PRIMARY KEY,
  revision  bigint NOT NULL CHECK (revision >= 0)
);

CREATE TABLE {{schema}}.policy_snapshots (
  org_id      text        NOT NULL,
  revision    bigint      NOT NULL,
  snapshot    jsonb       NOT NULL,
  created_by  text        NOT NULL,
  created_at  timestamptz NOT NULL,
  PRIMARY KEY (org_id, revision)
);

-- 任何策略表的行变动 → 该组织的版本号加 1
CREATE FUNCTION {{schema}}.bump_policy_revision() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  target_org text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    target_org := OLD.org_id;
  ELSE
    target_org := NEW.org_id;
  END IF;
  INSERT INTO {{schema}}.policy_revisions AS pr (org_id, revision) VALUES (target_org, 1)
    ON CONFLICT (org_id) DO UPDATE SET revision = pr.revision + 1;
  -- UPDATE 改了 org_id（正常不会发生）：旧组织也要加 1
  IF TG_OP = 'UPDATE' AND OLD.org_id IS DISTINCT FROM NEW.org_id THEN
    INSERT INTO {{schema}}.policy_revisions AS pr (org_id, revision) VALUES (OLD.org_id, 1)
      ON CONFLICT (org_id) DO UPDATE SET revision = pr.revision + 1;
  END IF;
  RETURN NULL;
END $$;

CREATE TRIGGER subjects_bump_revision AFTER INSERT OR UPDATE OR DELETE ON {{schema}}.subjects
  FOR EACH ROW EXECUTE FUNCTION {{schema}}.bump_policy_revision();
CREATE TRIGGER subject_accounts_bump_revision AFTER INSERT OR UPDATE OR DELETE ON {{schema}}.subject_accounts
  FOR EACH ROW EXECUTE FUNCTION {{schema}}.bump_policy_revision();
CREATE TRIGGER policy_groups_bump_revision AFTER INSERT OR UPDATE OR DELETE ON {{schema}}.policy_groups
  FOR EACH ROW EXECUTE FUNCTION {{schema}}.bump_policy_revision();
CREATE TRIGGER group_members_bump_revision AFTER INSERT OR UPDATE OR DELETE ON {{schema}}.group_members
  FOR EACH ROW EXECUTE FUNCTION {{schema}}.bump_policy_revision();
CREATE TRIGGER group_permissions_bump_revision AFTER INSERT OR UPDATE OR DELETE ON {{schema}}.group_permissions
  FOR EACH ROW EXECUTE FUNCTION {{schema}}.bump_policy_revision();
CREATE TRIGGER group_scopes_bump_revision AFTER INSERT OR UPDATE OR DELETE ON {{schema}}.group_scopes
  FOR EACH ROW EXECUTE FUNCTION {{schema}}.bump_policy_revision();
CREATE TRIGGER capability_overrides_bump_revision AFTER INSERT OR UPDATE OR DELETE ON {{schema}}.capability_overrides
  FOR EACH ROW EXECUTE FUNCTION {{schema}}.bump_policy_revision();

-- 快照只能追加：回滚是"写一份新的"，不是改旧的
CREATE FUNCTION {{schema}}.policy_snapshots_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'policy_snapshots 只能追加';
END $$;

CREATE TRIGGER policy_snapshots_no_update BEFORE UPDATE OR DELETE ON {{schema}}.policy_snapshots
  FOR EACH ROW EXECUTE FUNCTION {{schema}}.policy_snapshots_immutable();

-- 生产角色（若已按 roles.sql 建好）：Runtime / im-bot 只读；Console 可写
DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['subjects', 'subject_accounts', 'policy_groups', 'group_members',
                             'group_permissions', 'group_scopes', 'capability_overrides', 'policy_revisions'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'portico_app') THEN
      EXECUTE format('GRANT SELECT ON %I.%I TO portico_app', '{{schema}}', tbl);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'portico_console') THEN
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I.%I TO portico_console', '{{schema}}', tbl);
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'portico_console') THEN
    EXECUTE format('GRANT SELECT, INSERT ON %I.policy_snapshots TO portico_console', '{{schema}}');
  END IF;
END $$;
