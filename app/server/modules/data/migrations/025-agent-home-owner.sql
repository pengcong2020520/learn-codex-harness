-- s19：多 Agent 模式下原来的用户目录只归一个 Agent（部署级，一行）。
CREATE TABLE agent_data.agent_home_owner (
  instance_id uuid PRIMARY KEY, agent_id text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
-- 与 users 等全局表相同：只允许节点角色写入。
CREATE TRIGGER global_node_guard BEFORE INSERT OR UPDATE OR DELETE ON agent_data.agent_home_owner
  FOR EACH STATEMENT EXECUTE FUNCTION agent_data.require_global_node();
-- 已有节点角色补授权；新角色由 provisionNodeRoles 的 ALL TABLES 授权覆盖。
DO $$ DECLARE r text; BEGIN
 FOREACH r IN ARRAY ARRAY['agent_node_a','agent_node_b','agent_node_c'] LOOP
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN
   EXECUTE format('GRANT SELECT, INSERT ON agent_data.agent_home_owner TO %I', r);
  END IF;
 END LOOP;
END $$;
