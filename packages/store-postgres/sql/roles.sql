-- roles.sql —— 生产部署时的角色与授权（可选步骤，**不由 pnpm db:migrate 执行**）
--
-- 设计 §6：开发与测试环境不建角色，直接用现有账号；角色分离留到生产部署（M4）。
-- 这个文件是那时要跑的脚本，放在这里是为了让方案可评审、可复制。
--
-- 用法（用超级用户执行一次）：
--   psql "$PORTICO_DATABASE_URL" -v schema=portico -f packages/store-postgres/sql/roles.sql
--
-- 三个角色：
--   portico_owner  拥有 schema，执行迁移。只在 pnpm db:migrate 时使用
--   portico_app    运行时连接用：审计只能 INSERT/SELECT，幂等记录可读写，无 DDL
--   portico_maint  运维用：执行 purge_expired(integer)，以及 db:uncertain resolve（改幂等记录 + 写审计），无 DDL

\set ON_ERROR_STOP on

-- 密码用 \prompt 或 psql 变量传入，不要写进这个文件
--   psql -v app_password=... -v maint_password=...
\if :{?app_password}
\else
  \echo '需要 -v app_password=... （以及 -v maint_password=...）'
  \quit
\endif

CREATE ROLE portico_owner LOGIN;
CREATE ROLE portico_app   LOGIN PASSWORD :'app_password';
CREATE ROLE portico_maint LOGIN PASSWORD :'maint_password';

GRANT USAGE, CREATE ON SCHEMA :"schema" TO portico_owner;
GRANT USAGE ON SCHEMA :"schema" TO portico_app, portico_maint;

-- 运行时：审计只能追加与读取
GRANT SELECT, INSERT ON :"schema".audit_events TO portico_app;
-- 运行时：幂等记录需要读、占位、收尾、删除占位
GRANT SELECT, INSERT, UPDATE, DELETE ON :"schema".idempotency_records TO portico_app;
-- 运行时不能碰迁移记录
REVOKE ALL ON :"schema".schema_migrations FROM portico_app;

-- M-6（§17）：resolve 需要读、改、删幂等记录，并写 reconcile 审计。
-- 运行时（portico_app）本来就能读写幂等记录（见上），但不应该用它来做人工核对：
-- 核对必须用 portico_maint 连接，审计里的执行人才能和运行时区分开。
GRANT SELECT, UPDATE, DELETE ON :"schema".idempotency_records TO portico_maint;
GRANT SELECT, INSERT ON :"schema".audit_events TO portico_maint;

-- 清理：只给执行清理函数的权限。
-- 0003 起签名带参数（默认保留天数），授权必须按新签名写，否则 GRANT 会失败。
GRANT EXECUTE ON FUNCTION :"schema".purge_expired(integer) TO portico_maint;

-- 运行时绝不能执行清理：显式撤销，避免"默认授予 PUBLIC"的历史遗留
REVOKE EXECUTE ON FUNCTION :"schema".purge_expired(integer) FROM portico_app;
REVOKE EXECUTE ON FUNCTION :"schema".purge_expired(integer) FROM PUBLIC;

-- 0003 新增的两列：app 只需要读，不需要单独授权（列级授权默认跟随表级 SELECT）
-- 这里显式声明一遍，让"新列也能读"这件事在脚本里可见
GRANT SELECT (reason_code, reason_detail) ON :"schema".audit_events TO portico_app;

-- 迁移执行器需要读写迁移记录（由 portico_owner 执行）
GRANT SELECT, INSERT ON :"schema".schema_migrations TO portico_owner;
