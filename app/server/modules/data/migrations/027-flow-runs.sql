-- s20：协作流程的运行账本。每张表都带 owner_id，按运行主人分片校验写入（s17）。
-- kind 预留 delegation：委派也记成运行，进入同一本账。
CREATE TABLE agent_data.runs (
  instance_id uuid NOT NULL, id uuid NOT NULL, owner_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('flow','delegation')),
  flow_id text, flow_hash text, agent_versions jsonb NOT NULL DEFAULT '{}',
  status text NOT NULL CHECK (status IN ('running','waiting','needs-review','completed','cancelled','invalidated')),
  cursor text, step_count integer NOT NULL DEFAULT 0 CHECK (step_count >= 0),
  retries jsonb NOT NULL DEFAULT '{}', reason text, input text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz,
  PRIMARY KEY (instance_id, id), FOREIGN KEY (instance_id, owner_id) REFERENCES agent_data.users
);
CREATE INDEX runs_owner ON agent_data.runs(instance_id, owner_id, created_at DESC);
-- 每个节点每次尝试一行；lineage 是输入血缘（流程哈希 + Agent 版本 + 上游产物内容哈希），同血缘已通过的节点重启后跳过。
CREATE TABLE agent_data.run_steps (
  instance_id uuid NOT NULL, run_id uuid NOT NULL, owner_id uuid NOT NULL,
  node text NOT NULL, attempt integer NOT NULL CHECK (attempt >= 1),
  status text NOT NULL CHECK (status IN ('running','passed','failed','needs-review','cancelled','cleared')),
  lineage text, task_id text, thread_id text, checks jsonb, verdict text, error text,
  created_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz,
  PRIMARY KEY (instance_id, run_id, node, attempt),
  FOREIGN KEY (instance_id, run_id) REFERENCES agent_data.runs ON DELETE CASCADE
);
CREATE TABLE agent_data.run_artifacts (
  instance_id uuid NOT NULL, run_id uuid NOT NULL, owner_id uuid NOT NULL,
  artifact text NOT NULL, version integer NOT NULL CHECK (version >= 1), sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  node text NOT NULL, attempt integer NOT NULL, published_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (instance_id, run_id, artifact, version),
  FOREIGN KEY (instance_id, run_id) REFERENCES agent_data.runs ON DELETE CASCADE
);
CREATE TABLE agent_data.run_decisions (
  instance_id uuid NOT NULL, id uuid NOT NULL, run_id uuid NOT NULL, owner_id uuid NOT NULL,
  node text NOT NULL, decision text NOT NULL CHECK (decision IN ('approve','reject')),
  comment text, decided_by uuid NOT NULL, decided_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (instance_id, id),
  FOREIGN KEY (instance_id, run_id) REFERENCES agent_data.runs ON DELETE CASCADE,
  CHECK (decision = 'approve' OR length(btrim(coalesce(comment, ''))) > 0)
);
CREATE INDEX run_decisions_run ON agent_data.run_decisions(instance_id, run_id, decided_at);
-- 岗位任务的会话属于某次运行；普通会话列表不显示它们。
ALTER TABLE agent_data.conversations ADD COLUMN run_id uuid;
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['runs','run_steps','run_artifacts','run_decisions'] LOOP
  EXECUTE format('CREATE TRIGGER shard_owner_guard BEFORE INSERT OR UPDATE OR DELETE ON agent_data.%I FOR EACH ROW EXECUTE FUNCTION agent_data.require_shard_owner()', t);
 END LOOP;
END $$;
-- 已有节点角色补授权；新角色由 provisionNodeRoles 的 ALL TABLES 授权覆盖。
DO $$ DECLARE r text; BEGIN
 FOREACH r IN ARRAY ARRAY['agent_node_a','agent_node_b','agent_node_c'] LOOP
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN
   EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON agent_data.runs, agent_data.run_steps, agent_data.run_artifacts, agent_data.run_decisions TO %I', r);
  END IF;
 END LOOP;
END $$;
