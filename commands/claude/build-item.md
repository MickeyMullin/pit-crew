---
description: "Build one work item in the worktree and on the branch Pit View made for it: implement its brief with tests, verify it with the repo's checks, commit, push the branch, open one draft PR, and write a handoff. The push and the draft PR are its only GitHub writes. Stops to ask when the work needs a decision. Started by Pit View; needs --extra-instructions and --emit-json=<run-dir>, whose extra-instructions.txt is the brief."
argument-hint: "<dispatch-id> --extra-instructions --emit-json=<run-dir>"
---

Follow the instructions in `{{HOME}}/agents/prompts/build/build-item.md` in full. You are running as Claude Code — also read and apply `{{HOME}}/agents/prompts/review/claude-code-notes.md`.

ARGUMENTS: $ARGUMENTS

Read those per the prompt's Arguments section: the work item's task number, `--extra-instructions`, and `--emit-json=<run-dir>`, which is checked before anything else. All three are required, and nothing else is an argument. If the arguments are empty, say that Pit View starts this command from a work item's Start buttons, and stop.
