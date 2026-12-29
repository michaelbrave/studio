# Studio as a live office

December 15, 2026 · Codex review of the working tree, including pending changes · Proposal

**The first thing to get right is the second visit.** I started work elsewhere, closed
Studio, and came back an hour later. I want to recognize my bots, see what changed,
and answer the one question holding up a project. I should be able to do all three
without creating a job.

## What the office should feel like

Keep the small, stylized people and cutaway room. The strongest idea in the current
[renderer](../apps/web/office3d.js) is the reviewer standing beside a colleague.
That one spatial relationship says more than two independent status icons. Build on it.

* **At room scale**, give each project a recognizable landmark, such as a pinboard
  with its name and latest milestone. Angle pairs of desks around a shared worktable,
  leave sight lines between heads, and put taller props along the back walls. Keep
  seats stable as states change. Try this on one floor before changing floor navigation.
* **At desk scale**, make people recognizable by silhouette and a personal object.
  Keep model and provider in the inspector so changing models preserves identity.
  Use warm desk lamps against cool ambient light, soft contact shadows under chairs
  and feet, and a quieter background. Save the brightest contrast for requests.
* **In motion**, separate reading, typing and waiting. A reported test run can light a
  small monitor strip while the character watches. A question stops the typing,
  turns the character toward the aisle and raises a persistent question card.
  Show a generic working pose when the source supplies only a running flag.
  Never invent a progress percentage or imply two bots are collaborating from proximity.
* **On selection**, keep the room visible. Open one side panel with bot, project,
  source, last observation, recent exchange and the available action. Fit the camera
  to the remaining space on first focus and preserve manual framing on refresh.
  Keep the same actions in a keyboard-accessible list and the flat view. Reduced
  motion should skip camera travel and idle wandering.

Example with fictional activity

> **Juno · PhotoMode** — Waiting for you for 6 min  
> T3 · laptop · Synced 4 s ago  
> “Should the export include the original image?”  
> **Reply in this thread** · Open in T3

Show the actual decision buttons for a structured approval. Keep a free-text reply
distinct from granting permission. Put new jobs, hiring and resource settings one
level deeper. Keep a compact project summary visible, for example “2 active · 1 waiting
for capacity · 1 needs you”. A capacity wait should explain the constraint in the panel.

## Findings in priority order

| Priority | Evidence and consequence | Change and acceptance check |
| --- | --- | --- |
| First | [Hub state and attempt detail](../apps/hub/src/hub.ts#L440) return entire attempt rows. These can include the [gateway bearer token](../apps/hub/src/hub.ts#L910) and a memory brief. The [server](../apps/hub/src/server.ts#L137) checks access, but the UI receives fields it does not need. | Explicitly select public fields. Seed sentinel secrets and assert they are absent from serialized state, detail and grant responses. Keep raw grants server-side. |
| First | [Seat allocation](../packages/sim/src/index.ts#L329) skips occupants after eight desks. [Waiting and failed alerts](../apps/web/office3d.js#L1779) count rendered agents. Completed reviews already have an independent list. | Derive totals and alerts from the full session list before assigning seats. Test a ninth waiting bot and tenth failed bot. Both must be reachable without a desk. |
| First | [Refresh](../apps/web/app.js#L671) can leave the old room on screen when the hub fails. The [Live label](../apps/web/office3d.js#L1813) uses the local clock. | Track last successful observation per source separately from last activity. Disconnect one source, dim its desks, show last seen, and keep the other sources live. Reconnect without duplicating anyone. |
| Next | Every [two seconds](../apps/web/app.js#L1109), each tab requests [state](../apps/hub/src/hub.ts#L405), which waits for worker project lists, reads all jobs and attempts, and filters all attempts for each job. Slow responses can overlap. | Share a cached worker snapshot across tabs, group attempts by job once, and keep history on demand. Serialize or sequence refreshes. Test a delayed worker and two tabs, then measure payload and latency before considering streaming. |
| Next | [Agent removal](../apps/web/office3d.js#L1009) disposes the shirt texture but leaves per-agent geometries without explicit disposal. Shared materials complicate cleanup. | Cycle the same roster 100 times and check renderer geometry and texture counts after warm-up. Dispose owned resources and retain shared ones. This is a risk to measure, not a measured leak. |

## A small path beyond T3

1. **Observe.** Start with one opted-in T3 project. The existing [thread list call](../apps/hub/src/t3Worker.ts#L164)
   finds Studio launch markers. Verify listing scope, pagination and status semantics
   against the installed T3 before relying on broader discovery. Reconcile external
   threads with Studio attempts and [desk chats](../apps/hub/src/desk.ts) by connection
   and native thread ID. Fetch only summary metadata until selection. Observing
   must never install kits, reserve capacity, create jobs or trigger auto-resume.
2. **Address the right conversation.** A bot is a persistent identity, a session is a
   conversation, and a run is one unit of work. One bot can have two conversations.
   Show a chooser with project and last exchange when ambiguous. Never join on display
   name. For eligible Studio attempts, expose the existing [continue route](../apps/hub/src/server.ts#L88).
   [Continuation](../apps/hub/src/hub.ts#L940) can install a kit and rejects running
   attempts. Keep it separate from messaging an observed session. Offer “Open in source”
   when live steering is unavailable. Distinguish a submitted message from a confirmed reply.
3. **Manage explicitly.** Let each connector report what it can do for this session,
   such as read, reply, steer, respond to a request, stop, or launch. Recheck on the
   server. A reply should not enroll a bot in scheduling. Show resource use for observed
   work where reported, mark missing usage unknown, and apply Studio grants and restart
   policies only to managed work. Avoid counting a shared provider meter twice.
4. **Prove portability.** Pick the next source by daily usage and availability of
   supported session access. Test a read-only connector before designing a plugin SDK.
   Muse, Grokbot, Orca and Codex app are candidates. Exact products, interfaces and
   permissions have yet to be verified. Keep T3-specific worktrees and launch logic
   behind the existing integration.

**Demo that would convince me** — Open a thread outside Studio, see it appear once,
switch to another project, lose the connection, reconnect, then answer a request in
the original thread. No duplicate conversation, surprise launch or lost alert.

Scope was source review, the annotated repository screenshot, type checking and
the automated suite. No live provider calls, browser profiling or visual validation
of the working tree were part of this review.
