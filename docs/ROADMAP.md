# Roadmap

What Studio is for, what works now, and what's next. Keep this short; the reasoning lives in
[IDEAS.md](IDEAS.md), and [PLAN.md](PLAN.md) and the stage docs are the original design history.

## Goals

1. **Run agents anywhere, see them in one place.** Every machine's T3, plus sessions you run
   yourself (terminal Claude Code via hooks, anything via `studio report`), in the office.
2. **Start and orchestrate work.** Tasks with dependencies, placed on whichever machine has the
   repository and room, results handed from one task to the next, an Inbox for what needs you.
3. **Swappable setups.** Roles, kits (tool libraries) and per-role model routing, compared by
   your star ratings.

## Works now

- Office (3D, or a list without WebGL), staff, chat, job detail, ratings and leaderboard.
- Tasks: Inbox, dependencies, dependency results, any-machine placement, Producer proposals,
  autonomy levels, concurrency caps and the 75% plan reserve (IDEA-026, IDEA-032).
- Several machines: `studio join`, T3 pairing, kit delivery over RPC (IDEA-009).
- Seeing outside sessions: T3 threads (IDEA-029), Claude Code hooks and `studio report` (IDEA-033).
- Kits from your own tools, Studio MCP gateway, Command Code in T3 (IDEA-025, IDEA-028, IDEA-034).
- Updates: Studio and T3 update by themselves when agents are idle, with a check and
  rollback for T3 (IDEA-031).

## Next

- Report sessions from Codex and Command Code the way Claude Code's hooks do.
- Update a support machine's T3 from the main hub, when that machine's agents are idle.
- Push state to the browser (server-sent events) instead of polling every 2 seconds.
- Split `apps/hub/src/hub.ts` (over 2,000 lines) along tasks, placement and scene.
- Suggest routing from the leaderboard once there are enough ratings.
