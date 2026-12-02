-- roles.sql —— 生产部署时的角色与授权（可选步骤，**不由 pnpm db:migrate 执行**）
--
-- 设计 §6：开发与测试环境不建角色，直接用现有账号；角色分离留到生产部署（M4）。
-- 这个文件是那时要跑的脚本，放在这里是为了让方案可评审、可复制。
--
-- 用法（用超级用户执行一次）：
--   psql "$PORTICO_DATABASE_URL" -v schema=portico -f packages/store-postgres/sql/roles.sql
--
-- 四个角色：
--   portico_owner    拥有 schema，执行迁移。只在 pnpm db:migrate 时使用
--   portico_app      Runtime 与 im-bot 用：审计只能 INSERT/SELECT，幂等记录可读写，策略表只读，无 DDL
--   portico_maint    运维用：purge_expired(integer)、db:uncertain resolve、Console 角色的授予与撤销
--                    （pnpm console:grant / revoke / roles），无 DDL
--   portico_console  Console（pnpm console:serve 与 console:import / export / subject / capability /
--                    login-link）用：审计只读，策略表可写，Console 角色只读，操作记录只能追加
--
-- **顺序**：先 pnpm db:migrate（建表），再执行本脚本（建角色并授权）。
-- 之后新增的迁移会在角色已存在时自行授权（见各迁移文件末尾），不必重跑本脚本。

\set ON_ERROR_STOP on

-- 密码用 \prompt 或 psql 变量传入，不要写进这个文件
--   psql -v app_password=... -v maint_password=... -v console_password=...
\if :{?app_password}
\else
  \echo '需要 -v app_password=... （以及 -v maint_password=...）'
  \quit
\endif

CREATE ROLE portico_owner LOGIN;
CREATE ROLE portico_app   LOGIN PASSWORD :'app_password';
CREATE ROLE portico_maint LOGIN PASSWORD :'maint_password';
CREATE ROLE portico_console LOGIN PASSWORD :'console_password';

GRANT USAGE, CREATE ON SCHEMA :"schema" TO portico_owner;
GRANT USAGE ON SCHEMA :"schema" TO portico_app, portico_maint, portico_console;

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

-- 启动期检查（preflight）要读迁移版本：三个运行角色都只读
GRANT SELECT ON :"schema".schema_migrations TO portico_app, portico_maint, portico_console;

-- ---- 0006：策略表（Console 设计 §5）----
-- Runtime 与 im-bot 只读策略
GRANT SELECT ON :"schema".subjects, :"schema".subject_accounts, :"schema".policy_groups,
  :"schema".group_members, :"schema".group_permissions, :"schema".group_scopes,
  :"schema".capability_overrides, :"schema".policy_revisions TO portico_app;
-- Console 写策略。改动由触发器（以调用者身份执行）把 policy_revisions 加 1，所以 Console 也要能写它
GRANT SELECT, INSERT, UPDATE, DELETE ON :"schema".subjects, :"schema".subject_accounts,
  :"schema".policy_groups, :"schema".group_members, :"schema".group_permissions,
  :"schema".group_scopes, :"schema".capability_overrides, :"schema".policy_revisions TO portico_console;
-- 快照只能追加（触发器另外挡 UPDATE / DELETE）
GRANT SELECT, INSERT ON :"schema".policy_snapshots TO portico_console;

-- ---- 0005：Console 自身（Console 设计 §3 / §6）----
GRANT SELECT ON :"schema".audit_events TO portico_console;
-- Console 角色：Console 进程只能读，授予与撤销只能用 portico_maint 在服务器上执行
GRANT SELECT ON :"schema".console_roles TO portico_console;
GRANT SELECT, INSERT, DELETE ON :"schema".console_roles TO portico_maint;
GRANT SELECT, INSERT, UPDATE, DELETE ON :"schema".console_login_tokens, :"schema".console_sessions TO portico_console;
-- 撤销角色时要删掉此人的会话；maint 也能生成登录链接
GRANT SELECT, DELETE ON :"schema".console_sessions TO portico_maint;
GRANT SELECT, INSERT, DELETE ON :"schema".console_login_tokens TO portico_maint;
-- 操作记录只能追加
GRANT SELECT, INSERT ON :"schema".admin_events TO portico_console;
GRANT INSERT ON :"schema".admin_events TO portico_maint;

-- ---- 0007：策略使用方心跳（第 10 轮复核 R10-09）----
GRANT SELECT, INSERT, UPDATE ON :"schema".policy_consumers TO portico_app;
GRANT SELECT ON :"schema".policy_consumers TO portico_console;
