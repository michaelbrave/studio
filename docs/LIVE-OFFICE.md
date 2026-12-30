# Live office and specialist setup

## Watch a project

Choose **Watch** beside a project. The hub remembers the choice for everyone using
that Studio installation. It discovers active threads when a dashboard or status
client polls. Stopping observation leaves the original work running.

Click a character or use the roster, including agents who have no free desk. Studio
jobs keep their job inspector and existing chats open in the chat dock. Other T3
threads have their own inspector. Opening one retrieves recent activity. A watched
thread never gets a Studio worktree, kit, automatic restart or scheduling budget.

**Steer current turn** asks a supporting T3 worker to update a running turn. **Send
follow-up** starts another turn in the existing conversation. Both can consume
provider usage. The hub checks the thread again before sending to a watched bot.
Completed child threads and archived conversations require **Open in T3**.
One-time approvals are separate from messages. Use the original interface for
questions or decisions Studio cannot display. The hub retains recently finished
observations for ten minutes in memory. Work that starts and finishes between
polls may be missed.

## Equip a Blender Artist

1. Add a server named `blender` to `STUDIO_HOME/mcps.yaml`. The default home is
   `~/.config/studio`. A local Studio registration was created on the development
   machine. Other installations need their own paths. Merge this example into
   any existing registry.

   ```yaml
   servers:
     blender:
       type: stdio
       command: uv
       args: [run, --offline, --directory, /path/to/installed/mcp, blender-mcp]
       risk: L1
   ```

2. Choose **Hire an agent → Blender Artist**. Keep the **Blender modeling** kit
   selected. It already requests the Blender server. The role also equips guardrails
   and handoff. Give the artist a job in a dedicated worktree. Start the Blender
   bridge in the intended scene before requesting an interactive edit.
3. Inspect the assignment. The preview lists selected skills and MCP names.
   **Kit files delivered** records a successful worktree write. **Last tool request**
   records contact with the gateway, including a list or help request. Neither proves
   a skill was followed or that a scene changed. Verify the resulting file or scene.

The Blender MCP can execute code on the hub computer. Assign it only to workers
you trust with that access. Separate clients can still control the same open Blender
scene. Coordinate edits accordingly. Keep Blender out of department defaults if
only the specialist should receive it.

## Build a library

* Put each text-based skill under `STUDIO_HOME/skills/<name>/SKILL.md`. Use a
  distinct kebab-case name. Search the Tools step when hiring. A hired worker
  gets a copy of the selected skill at hire time.
* Registry choices appear as `studio/<name>` in the same picker. The worker's kit
  stores the server name. Secret headers and environment variables belong in the
  hub registry, which supports `${ENV_VAR}` references. The gateway connects lazily
  and limits each attempt to its grants. Direct MCP imports use the existing
  worktree configuration path and do not receive gateway policy enforcement.
* For reusable combinations create `STUDIO_HOME/kits/<name>/kit.yaml` alongside
  `skills/<skill-name>/SKILL.md`. See the [Blender kit](../kits/blender/kit.yaml)
  and [role](../roles/blender-artist/role.yaml). The kit's `gateway` list uses bare
  registry names. Studio checks role and kit content against the recorded snapshot
  at delivery. Start a new job if that content changed.
* A thread needs the gateway at launch for live grant changes. Removing all grants
  leaves the gateway with an empty list. Terminal attempts cannot make gateway tool
  calls. Configuring a remote worker requires a reachable gateway and a supported
  remote file layout. Use a trusted private connection.

## Isolation limits

Studio controls its own additions. It does not create an OS sandbox per role.
For local Codex jobs, Studio writes project overrides for standard user MCP tables
and detected user skill paths. Codex only uses project configuration in trusted
projects. See [Codex configuration](https://developers.openai.com/codex/config-basic/),
[MCP settings](https://developers.openai.com/codex/config-reference/) and
[skills](https://developers.openai.com/codex/skills/). For local Claude Code jobs,
Studio adds [permission rules](https://code.claude.com/docs/en/permissions)
for detected user servers and [skills](https://code.claude.com/docs/en/skills).
These rules govern invocation. A process may still load its global tools.

Plugins, system settings, other profiles, nested project tools, remote workers and
other runtimes may contribute tools independently. For strict separation, use a
dedicated T3 worker account with a clean harness profile and only Studio-managed
specialist tools. Existing conversations retain their own context. Root checkout
jobs skip kit files and refuse staff, explicit kits and MCP grants.

## Show sessions you run yourself

Agent sessions Studio didn't start can report themselves, from this machine or any other.

- **Claude Code:** run `studio hooks install` on the machine. Its sessions then appear on that
  machine's floor, or on *External sessions* if it isn't a worker. A session is named by its first
  prompt and shows the tool it is using. One waiting for permission raises its hand.
- On a machine that ran `studio join`, reports go to the main Studio. On a machine without Studio,
  copy `bin/studio-hook.mjs` there and set `STUDIO_URL` (and `STUDIO_KEY` when the main needs the
  access key).
- **Anything else:** call `studio report <start|prompt|tool|waiting|idle|end> --source <name> --id <session> --project <name>`,
  or `POST /api/report` with the same fields plus `machine`.

Reported sessions are read-only. They leave the office when they end, after 30 idle minutes, or
after 6 silent hours. `studio hooks remove` takes Studio's hooks out again and leaves your own.

## Publish a read-only status feed

An external adapter can replace `STUDIO_HOME/sessions.json` atomically with a JSON
array of summaries. Use a stable source name and unique session ID within that
source. Write current Unix milliseconds into `observedAt` on each successful poll.

```json
[{"source":"Example","id":"job-42","project":"Atrium","title":"Model props","status":"running","observedAt":1790000000000}]
```

Use `idle`, `preparing`, `queued`, `starting`, `running`, `waiting`, `completed`,
`failed`, `interrupted`, `cancelled` or `rolled_back`. A sample timestamp in the
past will show as stale. The hub marks entries stale after 60 seconds or a read
failure. Publish an empty array to clear the floor. The feed accepts up to 1,000
rows and one million characters. Keep private prompts and credentials out of titles.
This is a file interface. Each external framework still needs a publisher.
