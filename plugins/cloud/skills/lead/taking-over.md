<!-- shared-skill-version: 37 (delivered by the `cloud` plugin) -->

# Taking over a batch

Part of the `lead` skill, read only by the replacement lead of a batch another lead began, as `AGENTS.md` defines one.

Say that you are the replacement in your first comment on the tracking issue, then find where each lane stands before you start anything: the tracking issue (lanes comment, run log), each issue's labels and comments, each pull request's head, review threads and reader comments, and the earlier lead's children (`list_sessions`, by `parent_session_id`, or for a lead that ran in a claude.ai Project as below), which are yours as `AGENTS.md` allows a replacement lead.

- A reader's report on an earlier head still counts once you have checked the later merges of `main` as section 4 says. Start a reader only for a pull request that has none, or whose last report predates a fix; and a second review where one was due and none was started.
- Send a fix to the lane's own worker, by a `Lead:` comment on its pull request and a `send_message` to wake it. If it will not act on your word, escalate.
- If the earlier lead ran in a claude.ai Project, wherever you run: it is never archived, so only the owner's own words name you its replacement. Until they do, do not announce yourself as one: report its lanes as held and leave its sessions alone. Once they do, record the handover on the tracking issue, citing those words, find its children from its run log (each thread's parent is the coordinator), resolve their threads rather than archive them (if you cannot reach them, say so in your report), and remember that a replaced worker's thread can push only to its own branch (see `project-mode.md`).
- What the earlier lead did not record on the issue did not happen: decide an unrecorded decision again, and ask at Finish a question it escalated that has no answer recorded.
