# Handoff: Studio redesign (cost, concurrency, board)

Written 2026-12-03 at the end of a Claude Code session. Delete this file once the work below is
underway or captured elsewhere (docs/IDEAS.md, PLAN.md).

## Where things stand

- Repo: `E:\MasterHome\Projects\Tools\studio`, branch `main`, in sync with `origin/main` at `7c20407`.
- Just landed and pushed:
  - `52330ce`: launch queue (`pending_launches`, held while a plan is at its limit), scheduled
    updates (`updates.ts`), connection repair and T3 browser links (`connections.ts`,
    `t3-open.*`), token counts on jobs/chats (`tokens.ts`), office/3D view changes.
  - `7c20407`: merge of origin's plan-meter rework (`c65895e`) and ideas record (`64a7a31`).
    Kept origin's meter; carried over `workers` on each `UsageReport` entry, and
    `launchQueued()` asks machines with capacity-held jobs to re-check usage about once a minute
    so `capacityAvailable()` (needs a reading under 2 min old) can release them.
- Type check clean; `npm test`: 104/104 pass.
- Untracked, deliberately not committed: `studiolayout-fixes.png` (a screenshot in the repo root).
- Worth a manual look in the browser: the usage panel and the update buttons (`app.js` had a
  merge mishap that was caught by tests and repaired; confirm by eye).

### Running tests on this machine

The `node` on PATH (22.17) can't run `.ts`. In Git Bash:

```sh
export PATH="$(cygpath "$LOCALAPPDATA")/studio/node:$PATH"
npm run typecheck && npm test
```

Your real hub runs on :4600 from `~/.config/studio`. For a throwaway hub:
`STUDIO_HOME=<temp dir> STUDIO_PORT=4601 npm run hub`.

## What we found (hub.db, Nov 14–15, 51 jobs)

Usage was the Last Stand game jam (now **abandoned**; it was only a test bed for Studio) plus
PhotoMode.

**Tokens cost more than one session would.**
1. Automatic cross-check on almost everything: 21 reviews for 29 work jobs, each a separate
   high-effort agent in its own worktree re-reading the project. It applied to docs/copy jobs
   too (itch.io page, audio cue sheet).
2. Every job is a fresh thread in a fresh worktree, so each agent re-explores the codebase.
   Splitting by speciality (gameplay programmer, environment artist, designer...) multiplies this.
3. Fixes and resumes are new cold jobs. PhotoMode ran work → review → fix → review → fix →
   review; three Last Stand jobs were "(resume)" restarts.
4. The Studio Manager desk chat runs on Opus with the Studio MCP tools, as a middleman that
   writes briefs for other agents.

**Little real concurrency.** The work was mostly a dependency chain, and an Unreal project
(one editor, one packaging step) doesn't split across worktrees. The Producer's `depends_on`
is parsed (`handoff.ts` `parseCards`) but only pasted into card text (`workflow.ts`
`proposeCards`); nothing uses it to find parallel work or start the next card.

**The board went unused.** 20 cards: 17 in Review, 3 Blocked, 0 Done. Only 1 integration job
ever ran, because Done needs both Accept and Integrate clicks; agents merged their own work
instead. Only 1 card was written by the user; the rest came from the Studio Manager or were
backfilled from jobs. It was a delayed copy of the job list.

## Agreed direction (user, 2026-12-03)

The user agreed with the assessment, with these decisions:

- **Each agent (job) stays active for the whole project.** Follow-ups, fixes and resumes go
  into the same thread instead of new jobs. Caveat from the user: an agent idle too long
  loses the prompt cache.
- **Keep the 3D office view.** Not up for removal.
- Last Stand is abandoned; don't treat it as active work.

## Plan, in order

1. **Persistent per-project agents.**
   - Send follow-ups/fixes/resumes into the existing thread (T3 `t3_thread_send`, as
     `Desk.send` does) instead of `startJob` → new thread. Today `Hub.restart()`
     (`hub.ts` ~543) resumes a failed thread; generalise that.
   - Cache-aware: show each agent's idle time in the UI. When sending work after a long idle,
     offer "summarise and continue fresh": have the agent write its Handoff block, then start
     a new thread seeded with it, instead of reloading a huge cold history at full price.
   - Start a separate parallel agent only for clearly independent work, with the files it
     owns stated in the brief.
2. **Cheaper, opt-in reviews.**
   - Trigger: `Hub.startCrossChecks()` (`hub.ts` ~1000) runs for every job with
     `auto_review = 1` (the default, `db.ts`). Make it default off, or on only for code changes.
   - Reviewer gets the diff plus the job's Handoff notes rather than exploring the repo;
     run it on Sonnet at lower effort (`roles/critic/role.yaml` is `effort: high`, no model).
3. **Replace the board with an inbox:** *Needs you* (approvals, results to check),
   *Running*, *Done*. An approved/merged result finishes itself; no separate Integrate step
   needed for the common case. Board code: `board.ts`, `workflow.ts` (`syncBoard`,
   `startCard`, `integrate`), vault `board/cards/`.
4. **Token breakdown per project:** `tokens.ts` `readTokens()` already reads per-thread
   counts; aggregate into work / review / manager / restarts.
5. **Studio Manager optional or cheaper:** a one-line "send this to project X" box covers most
   of its use; where kept, Sonnet (`roles/studio-manager/role.yaml` defaults to Opus).
6. Smaller: a plain general-purpose role instead of many speciality roles.

## Rules to follow when resuming

- `AGENTS.md` (also via `CLAUDE.md`): any adopted, changed or rejected product/workflow idea gets
  an entry in `docs/IDEAS.md` **in the same commit** as the work. The decisions above (persistent
  agents, opt-in reviews, inbox instead of board, keep the 3D view) need entries, credited to the
  user, dated 2026-12-03, marked planned until shipped.
- Commit/push only when the user asks.

## Next step

The user was choosing between starting with **#1 (persistent per-project agents)** or
**#2 (cheaper reviews)**. #2 is the smaller, quicker saving; #1 is the bigger one.
