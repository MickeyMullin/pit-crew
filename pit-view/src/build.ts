// src/build.ts
// a build of a work item, the pure half (section 13 of DESIGN.md, Builds): the brief its session is handed, the branch it works on, the model it runs on, its command line, and the strict reading of the result.json it leaves. The runner is src/builds.ts and the rows are src/buildstore.ts
import { fileURLToPath } from 'node:url'
import { defaultBranchTemplate } from './config.ts'
import type { AgentSettings, Config, RunnerName, RunRunner, WorkSettings } from './config.ts'
import type { DispatchTask, SuggestedModel } from './dispatch.ts'
import { agyDirArgs, contextInvocation, extraInstructionsFlag, hermesInvocation, isHttpUrl, requestText, resumeInvocation, runners, shellWord } from './launcher.ts'
import type { Invocation, LaunchSpec, Parsed } from './launcher.ts'
import { resolveModels } from './models.ts'
import type { ModelEntry } from './models.ts'
import type { FinishedOn } from './buildstore.ts'
import { buildLabels } from './providers.ts'
import { localDateOf } from './time.ts'

export const buildCommand = 'build-item'
export const buildResultSchema = 'pit-crew/build-result@1'
// who Dispatch records as holding the task and as writing its notes
export const buildActor = 'pit-view'
// the handoff a build writes, in its own run folder
export const buildHandoffFile = 'HANDOFF.md'
// the longest answer a question takes, as the router's
export const buildAnswerMax = 20_000

// ---- the result ----

export type BuildResult = {
  schema: typeof buildResultSchema
  command: typeof buildCommand
  status: 'done' | 'needsInput' | 'failed'
  branch: string
  // the draft PR it opened; null when it stopped before one
  pr: number | null
  // the handoff document's path; null when it wrote none
  handoff: string | null
  summary: string
  question: string | null
  error: string | null
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const filled = (value: unknown): value is string => typeof value === 'string' && value.trim() !== ''
const resultKeys = ['schema', 'command', 'status', 'branch', 'pr', 'handoff', 'summary', 'question', 'error'] as const
const summaryMax = 4_000

// result.json as the build left it. branch is the one the build was given: a result that names another is not this build's
export const parseBuildResult = (text: string, branch: string): Parsed<BuildResult> => {
  const bad = (error: string): Parsed<BuildResult> => ({ ok: false, error })
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return bad('result.json is not JSON')
  }
  if (!isObject(value)) return bad('result.json is not an object')
  if (value.schema !== buildResultSchema) return bad(`schema is not ${buildResultSchema}`)
  if (value.command !== buildCommand) return bad(`command is not ${buildCommand}`)
  const extra = Object.keys(value).find((key) => !(resultKeys as readonly string[]).includes(key))
  if (extra !== undefined) return bad(`${extra.slice(0, 60)} is not a field of a build result`)
  if (value.status !== 'done' && value.status !== 'needsInput' && value.status !== 'failed') return bad('status must be done, needsInput, or failed')
  if (value.branch !== branch) return bad(`branch must be ${branch}, the branch the build was given`)
  if (value.pr !== null && (!Number.isSafeInteger(value.pr) || (value.pr as number) < 1)) return bad('pr must be a PR number or null')
  if (value.handoff !== null && !filled(value.handoff)) return bad('handoff must be a path or null')
  if (!filled(value.summary) || value.summary.length > summaryMax) return bad(`summary must be text of 1 to ${summaryMax} characters`)
  if (value.question !== null && !filled(value.question)) return bad('question must be text or null')
  if (value.error !== null && !filled(value.error)) return bad('error must be text or null')
  if (value.status === 'done' && value.pr === null) return bad('a done build must name the PR it opened')
  if (value.status === 'done' && value.handoff === null) return bad('a done build must name its handoff')
  if ((value.status === 'needsInput') !== (value.question !== null)) return bad('question must be set exactly when status is needsInput')
  if ((value.status === 'failed') !== (value.error !== null)) return bad('error must be set exactly when status is failed')
  return { ok: true, value: value as BuildResult }
}

// ---- the branch ----

const slugMax = 40

// a title as a branch holds it: ASCII, lowercase, words joined by dashes, cut at a word
export const slugOf = (title: string): string => {
  const words = title.normalize('NFKD').replace(/[\u0300-\u036f'’]/g, '').toLowerCase().split(/[^a-z0-9]+/).filter((word) => word !== '')
  let slug = ''
  for (const word of words) {
    const next = slug === '' ? word.slice(0, slugMax) : `${slug}-${word}`
    if (next.length > slugMax) break
    slug = next
  }
  return slug
}

export type BranchFacts = { id: number, title: string, kind: string | null, ticketKey: string | null, mmdd: string }

// the template filled in: {type} is fix for a bug and feat for anything else, {ticket} the ticket's key as it is written, and {slug} the title, or item-<id> when nothing of the title can be in a branch. A field with nothing to say takes the separators it leaves doubled with it
export const branchNameOf = (template: string, facts: BranchFacts): string => {
  const values: Record<string, string> = {
    type: facts.kind === 'bug' ? 'fix' : 'feat',
    slug: slugOf(facts.title) || `item-${facts.id}`,
    mmdd: facts.mmdd,
    id: String(facts.id),
    ticket: facts.ticketKey ?? '',
  }
  return template.replace(/\{([a-z]+)\}/g, (_match, field: string) => values[field] ?? '')
    .replace(/[-_.]*\/[-_./]*/g, '/')
    .replace(/([-_.])[-_.]+/g, '$1')
    .replace(/^[-_./]+|[-_./]+$/g, '')
}

// the branch of a task under the work settings' template, on this local day
export const branchFor = (settings: Pick<WorkSettings, 'branchTemplate'>, task: Pick<DispatchTask, 'id' | 'title' | 'kind' | 'externalTicket'>, nowMs: number, timeZone: string): string => {
  const { month, day } = localDateOf(nowMs, timeZone)
  return branchNameOf(settings.branchTemplate ?? defaultBranchTemplate, { id: task.id, title: task.title, kind: task.kind, ticketKey: task.externalTicket?.key ?? null, mmdd: `${String(month).padStart(2, '0')}${String(day).padStart(2, '0')}` })
}

// ---- the model ----

// where a build's model came from: the start's own pick, the task's suggested size, the build slot, the agent settings, or, for Gemini and OpenRouter, which the agent settings name no model for, the registry's first of the runner
export type BuildModelSource = 'picked' | 'size' | 'slot' | 'agent' | 'registry'
// model null is Codex's own configured model. provider is there for a Hermes model alone, which runs through the one its entry names
export type BuildModel = { model: string | null, provider?: string, source: BuildModelSource, notice: string | null }

// the model family each of Dispatch's sizes means on each provider, as Dispatch's own board labels them
export const sizeFamilies: Readonly<Record<RunnerName, Readonly<Record<SuggestedModel, string>>>> = {
  claude: { small: 'haiku', medium: 'sonnet', large: 'opus', epic: 'fable' },
  codex: { small: 'luna', medium: 'terra', large: 'sol', epic: 'astra' },
}

const isSized = (runner: RunRunner): runner is RunnerName => runner === 'claude' || runner === 'codex'
// what a build runs of a registry entry
const entryModel = (entry: ModelEntry): Pick<BuildModel, 'model' | 'provider'> => ({ model: entry.model, ...(entry.runner === 'hermes' ? { provider: entry.provider } : {}) })

// the Gemini and OpenRouter models a real build was seen to finish on, with its branch pushed and its PR open, before Pit View shipped them: what each runs, never its registry id, which the owner may give to another model
export const provenModels: readonly FinishedOn[] = [
  { runner: 'hermes', provider: 'openrouter', model: '~deepseek/deepseek-flash-latest' },
  { runner: 'hermes', provider: 'openrouter', model: 'moonshotai/kimi-k2.7-code' },
  { runner: 'hermes', provider: 'openrouter', model: 'qwen/qwen3-coder-flash' },
  { runner: 'agy', provider: null, model: 'gemini-4-neon-medium' },
  { runner: 'agy', provider: null, model: 'gemini-4-carbon-medium' },
  { runner: 'agy', provider: null, model: 'gemini-4-hydrogen-medium' },
]

// whether a registry entry may be offered for a build
export type Proven = (entry: ModelEntry) => boolean
// any model of Claude and Codex, as the owner asked; one of Gemini or OpenRouter once a real build on just that has finished, before it shipped or, by finished, in this store. OpenRouter's is the provider and the model together, and agy is told the model alone
export const provenBy = (finished: readonly FinishedOn[]): Proven => {
  const seen = [...provenModels, ...finished]
  return (entry) => isSized(entry.runner) || seen.some(({ runner, model, provider }) => runner === entry.runner && model === entry.model && (runner !== 'hermes' || provider === entry.provider))
}
// a trial build is how a model gets its first, so it takes any the owner names
export const anyModel: Proven = () => true

const agentModel = (agent: AgentSettings, runner: RunnerName): string | null => runner === 'claude' ? agent.claudeModel : agent.codexModel ?? null

// the pick, a registry id or for Claude a family's name, wins, then the task's size, then the build slot, then the agent settings. A size is a family: the slot's own model when it is of it, else the registry's first of the provider; Claude takes the family's name as it is, and Codex, which has no such alias, goes on to the slot and says so. A slot on the other provider cannot name a model for this one, so the agent settings do. Gemini and OpenRouter have neither: a size names no model of theirs, and the agent settings none, so the slot is followed by the registry's first entry of the runner, and a registry with none has nothing to run. Theirs are taken only when proven, whether picked, the slot's, or the registry's
export const chooseBuildModel = (config: Pick<Config, 'models' | 'agent'>, runner: RunRunner, size: SuggestedModel | null, picked: string | null = null, proven: Proven = provenBy([])): BuildModel | { problem: string } => {
  const { registry, slots } = resolveModels(config.models)
  const own = (entry: ModelEntry): boolean => entry.runner === runner
  if (picked !== null) {
    const entry = registry.find((candidate) => candidate.id === picked)
    // Claude takes a family's name with no entry for it, so the page can offer the model a size means
    if (entry === undefined && runner === 'claude' && Object.values(sizeFamilies.claude).includes(picked)) return { model: picked, source: 'picked', notice: null }
    if (entry === undefined) return { problem: `${picked} is not in the model registry` }
    if (!own(entry)) return { problem: `${picked} runs on ${entry.runner}, not ${runner}` }
    return proven(entry) ? { ...entryModel(entry), source: 'picked', notice: null } : { problem: `no build on ${picked} has finished yet, so only a trial build can be started on it` }
  }
  if (!isSized(runner)) {
    const listed = [slots.build, ...registry].filter(own)
    if (listed.length === 0) return { problem: `the model registry has no ${buildLabels[runner]} model` }
    const entry = listed.find(proven)
    if (entry === undefined) return { problem: `no build on a ${buildLabels[runner]} model of the registry has finished yet, so only a trial build can be started on one` }
    const notices = [
      ...(size === null ? [] : [`Dispatch suggests a ${size} model, and a size names no ${buildLabels[runner]} model.`]),
      ...(own(slots.build) && !proven(slots.build) ? [`The build slot names ${slots.build.id}, and no build on it has finished yet.`] : []),
    ]
    return { ...entryModel(entry), source: entry === slots.build ? 'slot' : 'registry', notice: notices.length === 0 ? null : notices.join(' ') }
  }
  let notice: string | null = null
  if (size !== null) {
    const family = sizeFamilies[runner][size]
    const found = [slots.build, ...registry].find((entry) => own(entry) && entry.model.toLowerCase().split(/[^a-z]+/).includes(family))
    if (found !== undefined) return { model: found.model, source: 'size', notice: null }
    if (runner === 'claude') return { model: family, source: 'size', notice: null }
    notice = `Dispatch suggests a ${size} model, and the registry has no ${buildLabels[runner]} model of that size (${family}).`
  }
  if (own(slots.build)) return { model: slots.build.model, source: 'slot', notice }
  const slotNotice = `The build slot names a model of ${buildLabels[slots.build.runner]}, so ${buildLabels[runner]} runs on the agent settings' model.`
  return { model: agentModel(config.agent, runner), source: 'agent', notice: notice === null ? slotNotice : `${notice} ${slotNotice}` }
}

// ---- the brief ----

export type BriefLine = { number: number, sourceKind: string, text: string | null, detail: string | null, sourceUrl: string | null }
export type BriefTicket = { key: string, summary: string | null, status: string | null, url: string | null }
export type BriefInput = {
  task: { id: number, title: string, kind: string | null, body: string, url: string }
  checklist: readonly { text: string, checked: boolean }[]
  register: readonly BriefLine[]
  ticket: BriefTicket | null
  constraints: string | null
}

const link = (url: string | null): string => isHttpUrl(url) ? url : 'no link'

// what every session of the build is handed. The task, the register lines, and the ticket are quoted from their sources; the constraints are the owner's own
export const briefText = ({ task, checklist, register, ticket, constraints }: BriefInput): string => {
  const lines = [
    `# Build brief: work item #${task.id}`,
    '',
    '## The task',
    '',
    `Dispatch task #${task.id}${task.kind === null ? '' : ` (${task.kind})`}: ${task.title}`,
    task.url,
    '',
    task.body.trim() === '' ? '(The task has no body.)' : task.body.trim(),
    '',
    '### Checklist',
    '',
    ...(checklist.length === 0 ? ['(The task has no checklist.)'] : checklist.map((item) => `- [${item.checked ? 'x' : ' '}] ${item.text}`)),
    '',
    '## The ticket',
    '',
  ]
  if (ticket === null) lines.push('(No ticket.)')
  else lines.push(`${ticket.key}: ${ticket.summary ?? '(its summary is not known here)'}${ticket.status === null ? '' : ` (${ticket.status})`}`, link(ticket.url))
  lines.push('', '## Register lines', '')
  if (register.length === 0) lines.push('(No register line is linked.)')
  for (const line of register) {
    lines.push(`- Line ${line.number} (${line.sourceKind}, ${link(line.sourceUrl)}): ${line.text ?? '(no text)'}`)
    if (line.detail !== null && line.detail.trim() !== '') lines.push(...line.detail.trim().split('\n').map((text) => `  ${text}`.trimEnd()))
  }
  lines.push('', '## Standing constraints', '', constraints ?? '(None are set.)')
  return `${lines.join('\n')}\n`
}

export type BuildPlace = { repo: string, branch: string, base: string, baseSha: string, worktree: string }

// where the last session of the build left off, for one that takes its work up: the handoff it wrote, else what git says of its branch
export type BuildEarlier = { why: string, handoff: string | null, commits: string | null, changes: string | null }
export type BuildAnswer = { question: string, answer: string }

const fence = (text: string): string[] => {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((match) => match[0].length))
  const mark = '`'.repeat(longest + 1)
  return [mark, text.trimEnd(), mark]
}

// the file a session reads with --extra-instructions: the brief, then this build's own place, and, for a session that goes on from another, what that one left and the owner's answer
export const instructionsText = (brief: string, place: BuildPlace, earlier: BuildEarlier | null, answer: BuildAnswer | null): string => {
  const lines = [
    brief.trimEnd(),
    '',
    '## This build',
    '',
    `Repository: ${place.repo}`,
    `Branch: ${place.branch}`,
    `Base: ${place.base} at ${place.baseSha}`,
    `Worktree: ${place.worktree}`,
  ]
  if (earlier !== null) {
    lines.push('', '## Where the last session left off', '', earlier.why, '')
    if (earlier.handoff !== null) lines.push('Its handoff:', '', ...fence(earlier.handoff))
    else {
      lines.push('It wrote no handoff. Its commits on the branch, newest first:', '', ...fence(earlier.commits ?? '(could not be read)'))
      lines.push('', 'What it left uncommitted in the worktree:', '', ...fence(earlier.changes ?? '(could not be read)'))
    }
  }
  if (answer !== null) lines.push('', '## The owner\'s answer', '', 'The last session stopped with this question:', '', ...fence(answer.question), '', 'The owner answered:', '', ...fence(answer.answer))
  return `${lines.join('\n')}\n`
}

// what a session resumed with the owner's answer is told, before its command
export const answerWords = (answer: string): string => `The owner has answered the question your last run of ${buildCommand} stopped with. The answer:\n\n${answer}\n\nGo on from where you stopped, in the same worktree and on the same branch. The run folder below is new, and its brief ends with your question and this answer.\n`

// ---- the command line ----

export const buildArgs = (dispatchId: number): string[] => [String(dispatchId), extraInstructionsFlag]

// a build takes far more tool turns than a review, and buildTimeoutMs ends one that goes on too long, so this only stops a session that never ends by itself
export const buildHermesTurns = 600

// what a Hermes session is asked. Its profile holds skills of its own, and no build-item among them, so the request names the prompt file where the others name the skill. Its shell turns git's hooks off and refuses every command with a force flag, create-only leases too, so it is told how to run the repository's hooks, and to make the first push under a pre-push hook that lets it only create the branch (hooks/create-only/pre-push), which origin holds it to as it does the lease. The hook's folder is looked for first, since git runs no hook at all from one that is missing
export const createOnlyHooks = fileURLToPath(new URL('../hooks/create-only', import.meta.url))
export const hermesBuildRequest = (spec: Pick<LaunchSpec, 'command' | 'args' | 'runDir' | 'home'>): string => [
  `Read ${spec.home}/agents/prompts/build/build-item.md in full and follow it exactly: it is the whole specification of the command below.`,
  '',
  'Two things about your shell that the file does not know:',
  '',
  '- Git hooks are turned off in it. Start every `git commit` and every `git push` with `GIT_CONFIG_COUNT=2`, as in `GIT_CONFIG_COUNT=2 git commit -F <file>`, so that the repository\'s own hooks run.',
  '- It refuses any command with a force flag, the create-only lease of the first push included. Where the file gives that lease, run this exact command instead, the branch filled in: `' + `test -x ${shellWord(`${createOnlyHooks}/pre-push`)} && GIT_CONFIG_COUNT=3 GIT_CONFIG_KEY_2=core.hooksPath GIT_CONFIG_VALUE_2=${shellWord(createOnlyHooks)} git push origin HEAD:refs/heads/<branch>` + '`. It creates the branch or fails, as the lease does, and it runs the repository\'s own pre-push hook too. When it says that the branch is on origin already, or is refused in any other way, stop as the file says, and never push the branch without it. Only where the file has you push plainly, to a branch an earlier session of this build has pushed, is it `GIT_CONFIG_COUNT=2 git push origin HEAD:refs/heads/<branch>`.',
  '',
  'Run this invocation:',
  '',
  requestText('', spec.command, spec.args, spec.runDir),
  '',
].join('\n')

// a new session, or the session that asked, resumed under its own id with the answer
export const buildInvocation = (runner: RunRunner, spec: LaunchSpec, resumed: { sessionId: string, words: string } | null): Invocation => {
  if (runner === 'hermes') {
    const own = { ...spec, hermesMaxTurns: buildHermesTurns }
    if (resumed !== null) {
      const again = resumeInvocation('hermes', own, resumed.sessionId, `${resumed.words}\n${hermesBuildRequest(spec)}`)
      // the folder the session ran in is the build's worktree, which it is to go on in, so it is never told to stay out of it; a Hermes that runs its command line through its gateway refuses that flag altogether
      return { ...again, args: again.args.filter((arg) => arg !== '--no-restore-cwd') }
    }
    const fresh = hermesInvocation(own)
    return { ...fresh, promptFile: { path: fresh.promptFile!.path, text: hermesBuildRequest(spec) } }
  }
  if (resumed === null) return runners[runner].invocation(spec)
  if (runner === 'agy') {
    if (spec.agyModel === undefined) throw new Error('an agy build needs an agy entry from the model registry')
    // agy goes on with a conversation by its id, which holds the command's instructions already, but it keeps neither the model nor the added folders
    return { command: 'agy', args: ['-p', `${resumed.words}\n${requestText('/', spec.command, spec.args, spec.runDir)}`, '--conversation', resumed.sessionId, '--model', spec.agyModel, '--output-format', 'stream-json', ...agyDirArgs(spec)], stdin: null }
  }
  return contextInvocation(runner, spec, { session: { id: resumed.sessionId, fork: false }, words: () => resumed.words, file: null, record: {}, recheck: async () => null, gate: () => null, fallback: null })
}

// ---- the notes ----

const durationWords = (ms: number): string => {
  const minutes = Math.max(1, Math.round(ms / 60_000))
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`
}

export const startNote = (runner: RunRunner, model: string | null, branch: string, base: string): string =>
  `Pit View started a build on ${buildLabels[runner]}${model === null ? '' : ` (${model})`}, on branch ${branch} off ${base}.`
export const doneNote = (runner: RunRunner, pr: number, url: string | null, summary: string, ms: number, session: string | null): string =>
  `The build on ${buildLabels[runner]} finished in ${durationWords(ms)} and opened draft PR #${pr}${url === null ? '' : ` (${url})`}.\n\n${summary}${session === null ? '' : `\n\nSession: ${session}`}`
export const questionNote = (runner: RunRunner, question: string): string =>
  `The build on ${buildLabels[runner]} stopped with a question. Answer it on the work item's page in Pit View.\n\n${question}`
export const endedNote = (runner: RunRunner, why: string, branch: string | null, released: boolean): string =>
  `The build on ${buildLabels[runner]} ${why}${branch === null ? '' : ` Its branch ${branch} and its worktree are kept.`}${released ? ' The task is released.' : ''}`
