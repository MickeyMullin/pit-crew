// src/commands.ts
// whether the Claude slash commands Pit View starts are installed (section 8 of DESIGN.md, Launching runs, Installed commands): a Claude run is told /<command>, which Claude finds only as ~/.claude/commands/<command>.md, so a start on Claude whose file is missing is refused up front with the reason, instead of launching a session that cannot find its command. Only the file's existence is read, never its contents, and it is read again each time an offer is built and each time a start is decided, so an install takes effect without a restart
import { join } from 'node:path'

// the commands a Claude run of Pit View's is told with a leading slash; nothing else is checked, so a command nobody listed is never refused here
export const claudeCommands: readonly string[] = ['review-pr', 'review-stack', 'review-dependabot', 'review-dependabot-sweep', 'relevancy-pr', 'fix-pr', 'fix-ci', 'update-pr', 'research-items', 'build-item']

// the file Claude reads a command from; the child's HOME is the owner's, and no CLAUDE_CONFIG_DIR reaches it, so this is the only place it looks
export const claudeCommandFile = (home: string, command: string): string => join(home, '.claude', 'commands', `${command}.md`)

// the commands whose file is missing now; the server reads it with readMissingCommands
export type MissingCommands = ReadonlySet<string>

export const noneMissing: MissingCommands = new Set()

// one read of every file in claudeCommands; isFile answers whether a regular file is at the path, following a link as Claude does, and false for anything it cannot tell
export const readMissingCommands = (home: string, isFile: (path: string) => boolean): MissingCommands =>
  new Set(claudeCommands.filter((command) => !isFile(claudeCommandFile(home, command))))

// why a start of the command on Claude is refused, written with ~ so no home path reaches a page or a log
export const missingCommandText = (command: string): string =>
  `the Claude command /${command} is not installed: ~/.claude/commands/${command}.md is missing. Install it with scripts/deploy-reviews.sh --install in pit-crew`

// the refusal for a start of this command on this runner, or null: only a Claude start is refused, since Codex, Hermes, and agy find their commands elsewhere
export const commandRefusal = (missing: MissingCommands, command: string, runner: string): string | null =>
  runner === 'claude' && missing.has(command) ? missingCommandText(command) : null
