---
name: build-item
description: Build one work item in the worktree and on the branch Pit View made for it, implementing its brief with tests, verifying it with the repo's checks, committing, pushing the branch, opening one draft PR, and writing a handoff. The push and the draft PR are its only GitHub writes. Stops to ask when the work needs a decision. Started by Pit View; needs --extra-instructions and --emit-json=<run-dir>, whose extra-instructions.txt is the brief.
---

# Build a work item

Follow the instructions in `{{HOME}}/agents/prompts/build/build-item.md` in full. That file is the whole specification for this task — read it before doing anything else, and follow it as written rather than substituting your own process.

The invocation carries the work item's task number, `--extra-instructions`, and `--emit-json=<run-dir>`, which the prompt checks before anything else. Pass them to the prompt and follow its Arguments section. All three are required: Pit View starts this command from a work item's Start buttons, and with no brief there is nothing to build, so say so and stop.

The prompt is written to be agent-agnostic. `claude-code-notes.md` sits beside the review prompts and is **not** part of this skill: it covers Claude Code's own execution quirks and does not apply here. Ignore any instruction in the prompt to load it unless you are in fact running as Claude Code.

If the prompt file is not there, stop and say so rather than improvising from this description. Its path is fixed when the skill is installed, so a missing file means the install is incomplete — not that you should carry on without it.
