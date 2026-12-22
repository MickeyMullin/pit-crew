---
name: research-items
description: Research the open lines of Pit View's register read-only in this repository, a verdict (Done, In progress, Not started, Can't verify, Not code) and its evidence for each, handed over as one research batch. Add --emit-json=<run-dir> to write the batch and the result to that directory for Pit View to post.
---

# Research the register's open lines

Follow the instructions in `{{HOME}}/agents/prompts/research/research-items.md` in full. That file is the whole specification for this task — read it before doing anything else, and follow it as written rather than substituting your own process.

The invocation may carry `--api=<base-url>`, naming Pit View's address, and `--emit-json=<run-dir>`, which the prompt checks before anything else. Pass them to the prompt and follow its Arguments section. If the invocation carries neither, read the register from the deployed app's address and write the batch to the output folder, as the prompt's Output section says; that is the normal case when run by hand, not an error.

The prompt is written to be agent-agnostic. `claude-code-notes.md` sits beside the review prompts and is **not** part of this skill: it covers Claude Code's own execution quirks and does not apply here. Ignore any instruction in the prompt to load it unless you are in fact running as Claude Code.

If the prompt file is not there, stop and say so rather than improvising from this description. Its path is fixed when the skill is installed, so a missing file means the install is incomplete — not that you should carry on without it.
