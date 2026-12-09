// test/fixtures/workflows.ts
// an invented GitHub Actions world for the scenario's repository, as GitHub's REST API answers it: the workflows it lists and each one's runs, newest first. Every login, id, SHA, and URL here is made up
import type { RawRestActor, RawWorkflow, RawWorkflowRun } from '../../src/workflows.ts'
import { scenario } from './scenario.ts'

const user = (login: string): RawRestActor => ({ login, avatar_url: `https://avatars.example.test/${login}.png`, type: 'User' })
export const actionsBot: RawRestActor = { login: 'github-actions[bot]', avatar_url: 'https://avatars.example.test/github-actions.png', type: 'Bot' }

export const listedLogin = 'alex-mendez'
export const unlistedLogin = 'river-stone'

export type RunSeed = Partial<RawWorkflowRun> & { id: number, workflow_id: number, run_number: number }

// a run with every field GitHub sends that Pit View reads, completed successfully on main unless the seed says otherwise
export const run = (seed: RunSeed): RawWorkflowRun => ({
  run_attempt: 1,
  event: 'push',
  status: 'completed',
  conclusion: 'success',
  head_branch: 'main',
  head_sha: `${String(seed.id).padEnd(8, '0')}${'a'.repeat(32)}`,
  html_url: `https://github.com/${scenario.repo}/actions/runs/${seed.id}`,
  created_at: '2026-10-26T12:00:00Z',
  run_started_at: '2026-10-26T12:00:00Z',
  actor: user(listedLogin),
  triggering_actor: user(listedLogin),
  ...seed,
})

export const workflowList: RawWorkflow[] = [
  { id: 501, name: 'Deploy Main to Dev', path: '.github/workflows/deploy-dev.yml', state: 'active' },
  { id: 502, name: 'Apply Azure Infrastructure', path: '.github/workflows/infra.yml', state: 'active' },
  { id: 503, name: 'Deploy Version to QA', path: '.github/workflows/deploy-qa.yml', state: 'active' },
  { id: 504, name: 'Promote Tested QA Digests to Production', path: '.github/workflows/promote.yml', state: 'active' },
  { id: 505, name: 'Unit Tests', path: '.github/workflows/tests.yml', state: 'active' },
]

// each workflow's newest runs, newest first, and the success a separate read finds when they hold none
export type ActionsWorld = { workflows: RawWorkflow[], runs: Record<number, RawWorkflowRun[]>, successes: Record<number, RawWorkflowRun[]> }

export const actionsWorld = (): ActionsWorld => ({
  workflows: structuredClone(workflowList),
  runs: {
    // the latest succeeded, started by someone the people settings list
    501: [run({ id: 9101, workflow_id: 501, run_number: 88, run_started_at: '2026-10-26T13:30:00Z', created_at: '2026-10-26T13:30:00Z' })],
    // the latest failed, started by hand by someone not listed; the success before it was scheduled, under the Actions bot
    502: [
      run({ id: 9202, workflow_id: 502, run_number: 41, conclusion: 'failure', event: 'workflow_dispatch', run_started_at: '2026-10-26T11:00:00Z', created_at: '2026-10-26T11:00:00Z', actor: user(unlistedLogin), triggering_actor: user(unlistedLogin) }),
      run({ id: 9201, workflow_id: 502, run_number: 40, event: 'schedule', run_started_at: '2026-10-25T06:00:00Z', created_at: '2026-10-25T06:00:00Z', actor: actionsBot, triggering_actor: actionsBot }),
    ],
    // a re-run in progress on a tag: the viewer started attempt 2 of a run sam-tran started
    503: [run({ id: 9302, workflow_id: 503, run_number: 17, run_attempt: 2, status: 'in_progress', conclusion: null, head_branch: 'v2.4.0', run_started_at: '2026-10-26T14:00:00Z', created_at: '2026-10-26T09:00:00Z', actor: user('sam-tran'), triggering_actor: user(scenario.viewer) })],
    // waiting for an environment's approval
    504: [run({ id: 9402, workflow_id: 504, run_number: 6, status: 'waiting', conclusion: null, event: 'workflow_dispatch', head_branch: 'v2.3.1', run_started_at: '2026-10-26T13:00:00Z', created_at: '2026-10-26T13:00:00Z', actor: user('lee-park'), triggering_actor: user('lee-park') })],
    505: [],
  },
  successes: {
    503: [run({ id: 9300, workflow_id: 503, run_number: 15, head_branch: 'v2.3.9', run_started_at: '2026-10-24T10:00:00Z', created_at: '2026-10-24T10:00:00Z', actor: user('priya-k'), triggering_actor: user('priya-k') })],
    504: [],
    505: [],
  },
})

const listPath = /^repos\/([^/]+\/[^/]+)\/actions\/workflows\?per_page=100$/
const runsPath = /^repos\/([^/]+\/[^/]+)\/actions\/workflows\/(\d+)\/runs\?(.+)$/

// gh's answer to one read of the Actions API in this world, or null when the call is not one; a repository other than the scenario's has no Actions at all
export const actionsAnswer = (world: ActionsWorld, args: readonly string[]): { code: number, stdout: string, stderr: string } | null => {
  if (args[0] !== 'api' || args.length !== 2) return null
  const path = args[1] ?? ''
  const list = listPath.exec(path)
  const runs = runsPath.exec(path)
  const repo = list?.[1] ?? runs?.[1]
  if (repo === undefined) return null
  if (repo !== scenario.repo) return { code: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' }
  if (list !== null) return { code: 0, stdout: JSON.stringify({ total_count: world.workflows.length, workflows: world.workflows }), stderr: '' }
  const id = Number(runs?.[2])
  const query = new URLSearchParams(runs?.[3] ?? '')
  const found = query.get('status') === 'success' ? world.successes[id] ?? [] : world.runs[id] ?? []
  const page = found.slice(0, Number(query.get('per_page') ?? '30'))
  return { code: 0, stdout: JSON.stringify({ total_count: found.length, workflow_runs: page }), stderr: '' }
}

// whether a gh call read the Actions API
export const isActionsRead = (args: readonly string[]): boolean => args[0] === 'api' && /^repos\/[^/]+\/[^/]+\/actions\//.test(args[1] ?? '')
