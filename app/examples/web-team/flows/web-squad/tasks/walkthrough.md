按 page-review 的方法，对照 PRD 的验收标准逐条巡查开发交付的页面。

- 在页面源码里为每条验收标准找证据，找不到就记为一条问题。
- 结论写成 JSON：{"verdict": "pass" 或 "fail", "issues": [{"where", "problem", "fix"}]}。任何一条不满足就写 "fail"；全部满足才写 "pass"。
- 只把 PRD 要求的内容作为打回理由，个人偏好不写进 issues。
- 只写本任务指定的产物文件。
