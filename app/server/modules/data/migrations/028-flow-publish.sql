-- 发布前留下持久标记；进程在文件改名中退出时，恢复过程只核对，不盲目重放。
ALTER TABLE agent_data.run_steps
  ADD COLUMN publish_started_at timestamptz,
  ADD COLUMN publish_finished_at timestamptz;
