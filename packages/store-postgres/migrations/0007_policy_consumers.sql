-- 0007_policy_consumers.sql —— 策略使用方的心跳（第 10 轮复核 R10-09）
--
-- **不要改 0001–0006**：它们已经执行过，checksum 必须保持不变。
--
-- db 策略来源下，Runtime 与 im-bot 每个刷新周期（10 秒）写一行：我是谁、加载到了哪个版本。
-- Console 据此判断"改动是不是真的生效了"：没有 Runtime 心跳（例如 Runtime 还在 code 模式），
-- 或者有使用方停在旧版本，页面上就提示，而不是照常显示"10 秒内生效"。
--
-- 这张表**不挂**版本号触发器：心跳不是策略改动。

CREATE TABLE {{schema}}.policy_consumers (
  org_id     text        NOT NULL,
  consumer   text        NOT NULL CHECK (consumer IN ('runtime', 'im-bot')),
  instance   text        NOT NULL CHECK (instance ~ '^[A-Za-z0-9._:@-]{1,128}$'),
  revision   bigint      NOT NULL CHECK (revision >= 0),
  seen_at    timestamptz NOT NULL,
  PRIMARY KEY (org_id, consumer, instance)
);

CREATE INDEX policy_consumers_seen ON {{schema}}.policy_consumers (org_id, seen_at DESC);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'portico_app') THEN
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I.policy_consumers TO portico_app', '{{schema}}');
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'portico_console') THEN
    EXECUTE format('GRANT SELECT ON %I.policy_consumers TO portico_console', '{{schema}}');
  END IF;
END $$;
