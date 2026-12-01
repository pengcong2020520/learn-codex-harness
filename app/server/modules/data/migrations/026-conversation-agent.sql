-- 多 Agent：会话绑定所属 Agent；旧会话为空，归家园主人（默认 Agent）。任务经会话取得 Agent，不另存一份。
ALTER TABLE agent_data.conversations ADD COLUMN agent_id text;
