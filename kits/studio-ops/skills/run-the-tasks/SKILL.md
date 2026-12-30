---
name: run-the-tasks
description: Keep Studio's tasks an accurate picture of the work and use them to orchestrate it across machines. Use whenever work is planned, started, finished or dropped, and when the user asks "what's left?" or "what's going on?".
---

Tasks are how Studio orchestrates work. The user sees them in the Inbox (Needs you / Running /
Done), so everything planned, running or waiting on them should be a task.

- Every job started with `studio_start_job` becomes a running task automatically.
- Work the user wants done: `studio_add_task`. It starts by itself as soon as it can (its
  dependencies are done and a machine has room). With `propose: true` it waits for the user's
  approval instead. Give acceptance criteria in the brief.
- A goal with several steps: `studio_plan` (the Producer proposes tasks with dependencies), or
  `studio_add_task` yourself for 2-3 obvious steps, using `dependsOn` so a step starts when the
  step before it is accepted and receives its results. Steps that don't depend on each other run
  in parallel.
- Other machines: pass `anyMachine: true` when the work can run on any computer that has the
  same repository; Studio picks the least busy one. A task that builds on another task's git
  branch stays on that task's machine, because that's where the branch is.
- Proposed tasks wait for the user. Never approve, accept or discard on their behalf; when they
  say so, use `studio_task` (`approve`, `accept`, `send_back` with a note, `retry`, `discard`).
- `send_back` continues the same agent in its own thread, which is cheaper than a new task.
- Before adding a task, check `studio_tasks` so you don't add one that's already there.
- When asked for status, answer from `studio_tasks` and `studio_status` together: what needs the
  user, what is running where, and what was finished.
