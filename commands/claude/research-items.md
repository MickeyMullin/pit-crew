---
description: "Research the open lines of Pit View's register read-only in this repository: a verdict (Done, In progress, Not started, Can't verify, Not code) and its evidence for each, handed over as one research batch. Add --emit-json=<run-dir> to write the batch and the result to that directory for Pit View to post."
argument-hint: "[--api=<base-url>] [--emit-json=<run-dir>]"
---

Follow the instructions in `{{HOME}}/agents/prompts/research/research-items.md` in full. You are running as Claude Code — also read and apply `{{HOME}}/agents/prompts/review/claude-code-notes.md`.

ARGUMENTS: $ARGUMENTS

Read those per the prompt's Arguments section: an optional `--api=<base-url>` naming Pit View's address, and an optional `--emit-json=<run-dir>`, checked before anything else. Nothing else is an argument. If the arguments are empty, read the register from the deployed app's address and write the batch to the output folder, as the prompt's Output section says.
