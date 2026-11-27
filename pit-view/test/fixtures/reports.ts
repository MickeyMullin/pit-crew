// test/fixtures/reports.ts
// the invented reports that report storage is tested against (section 10 of DESIGN.md, Report storage): a tandem review whose two reviewers ran on different models, a degraded tandem that ended on one surviving draft, the built tandem that records one model, a review run by hand with no run behind it, and a fix report. Every name, SHA, URL, and model here is made up
import type { RunModels } from '../../src/models.ts'
import { reviewResult, fixResult } from '../helpers.ts'

export const reportsRepo = 'octo-example/orbit'

// full SHAs the results carry, and the short form each report's first line carries
export const heads = {
  106: '106aaaa0000000000000000000000000000000a1',
  107: '107bbbb0000000000000000000000000000000b2',
  103: '103cccc0000000000000000000000000000000c3',
  113: '113dddd0000000000000000000000000000000d4',
  101: '101eeee0000000000000000000000000000000e5',
} as const

const short = (sha: string): string => sha.slice(0, 7)

// a review report as the prompts write it: the Reviewed commit line first, then the summary index
export const reviewBody = (number: number, branch: string, sha: string, findings: readonly string[]): string => [
  `Reviewed commit: \`${branch}\` @ \`${short(sha)}\``,
  'Fix attempts: 0',
  '',
  `# Review of #${number}`,
  '',
  '## Summary',
  '',
  ...(findings.length === 0 ? ['No actionable findings.'] : findings.map((priority) => `- **${priority}**`)),
  '',
  ...findings.map((priority, index) => `**[${priority}] Invented finding ${index + 1}**\n\nThe invented reason it matters.\n`),
].join('\n')

// fix-pr's report: its PR line first
export const fixBody = (number: number, branch: string, sha: string): string => [
  `PR: #${number} \`${branch}\` @ \`${short(sha)}\``,
  'Source: remote',
  '',
  '## Requests',
  '',
  '- Back off between retries: fixed',
].join('\n')

// the tandem of #106 as the conductor (#1109) will record it: two reviewers on two models, each named in its draft's file name by its registry id, and the consolidator on a third
export const tandemModels: RunModels = {
  roles: [
    { role: 'reviewer', id: 'sonnet', runner: 'claude', provider: 'anthropic', model: 'sonnet', fallback: false, outcome: 'done' },
    { role: 'reviewer', id: 'gpt-6.1-terra', runner: 'codex', provider: 'openai', model: 'gpt-6.1-terra', fallback: false, outcome: 'done' },
    { role: 'consolidator', id: 'opus', runner: 'claude', provider: 'anthropic', model: 'opus', fallback: false, outcome: 'done' },
  ],
  degraded: false,
}

// the degraded tandem of #107: its second reviewer failed and left no draft, so the review ended on one
export const degradedModels: RunModels = {
  roles: [
    { role: 'reviewer', id: 'sonnet', runner: 'claude', provider: 'anthropic', model: 'sonnet', fallback: false, outcome: 'done' },
    { role: 'reviewer', id: 'kimi-code', runner: 'hermes', provider: 'openrouter', model: 'moonshotai/kimi-k2.7-code', fallback: true, outcome: 'failed' },
    { role: 'consolidator', id: 'sonnet', runner: 'claude', provider: 'anthropic', model: 'sonnet', fallback: false, outcome: 'done' },
  ],
  degraded: true,
}

// what the built, prompt-driven tandem records today: the one model Pit View started it with
export const builtTandemModels: RunModels = {
  roles: [{ role: 'reviewer', id: 'sonnet', runner: 'claude', provider: 'anthropic', model: 'sonnet', fallback: false, outcome: null }],
  degraded: false,
}

export const fixModels: RunModels = {
  roles: [{ role: 'session', id: 'sonnet', runner: 'claude', provider: 'anthropic', model: 'sonnet', fallback: false, outcome: null }],
  degraded: false,
}

// each case: the run (null for the review run by hand), its result, and the files it leaves in the reports folder
export type ReportCase = {
  number: number
  branch: string
  run: { command: string, args: string[], label: string, models: RunModels | null } | null
  result: Record<string, unknown> | null
  files: Record<string, string>
}

export const reportCases = {
  tandem: {
    number: 106,
    branch: 'refactor/orb-377-invoice-renderer',
    run: { command: 'review-pr', args: ['106', '--tandem'], label: 'Tandem review', models: tandemModels },
    result: reviewResult({ target: { repo: reportsRepo, pr: 106 }, reviewed: { kind: 'commit', sha: heads[106] }, report: '~/agents/output/PR-106.md', fixAttempts: 1, ci: 'green' }),
    files: {
      'PR-106.md': reviewBody(106, 'refactor/orb-377-invoice-renderer', heads[106], ['P1']),
      'PR-106-sonnet.md': reviewBody(106, 'refactor/orb-377-invoice-renderer', heads[106], ['P1', 'P3']),
      'PR-106-gpt-6.1-terra.md': reviewBody(106, 'refactor/orb-377-invoice-renderer', heads[106], ['P2']),
    },
  },
  degraded: {
    number: 107,
    branch: 'perf/batch-inserts',
    run: { command: 'review-pr', args: ['107', '--tandem', '--no-post'], label: 'Tandem review', models: degradedModels },
    result: reviewResult({ target: { repo: reportsRepo, pr: 107 }, reviewed: { kind: 'commit', sha: heads[107] }, verdict: 'clean', findings: [], posted: null, notPostedReason: 'noPost', report: '~/agents/output/PR-107.md' }),
    files: {
      'PR-107.md': reviewBody(107, 'perf/batch-inserts', heads[107], []),
      'PR-107-sonnet.md': reviewBody(107, 'perf/batch-inserts', heads[107], ['P3']),
    },
  },
  builtTandem: {
    number: 103,
    branch: 'feat/fuzzy-customer-search',
    run: { command: 'review-pr', args: ['103', '--tandem', '--no-post'], label: 'Tandem self-review', models: builtTandemModels },
    result: reviewResult({ target: { repo: reportsRepo, pr: 103 }, reviewed: { kind: 'commit', sha: heads[103] }, posted: null, notPostedReason: 'ownPr', report: '~/agents/output/PR-103.md' }),
    files: {
      'PR-103.md': reviewBody(103, 'feat/fuzzy-customer-search', heads[103], ['P2']),
      'PR-103-sonnet.md': reviewBody(103, 'feat/fuzzy-customer-search', heads[103], ['P2']),
      'PR-103-gpt-6.1-terra.md': reviewBody(103, 'feat/fuzzy-customer-search', heads[103], ['P1']),
    },
  },
  byHand: {
    number: 113,
    branch: 'fix/sticky-header',
    run: null,
    result: null,
    files: { 'PR-113.md': reviewBody(113, 'fix/sticky-header', heads[113], ['P3']) },
  },
  fix: {
    number: 101,
    branch: 'fix/webhook-retry',
    run: { command: 'fix-pr', args: ['101'], label: 'Fix session', models: fixModels },
    result: fixResult({ head: { sha: heads[101] }, report: '~/agents/output/FIX-101.md' }),
    files: { 'FIX-101.md': fixBody(101, 'fix/webhook-retry', heads[101]) },
  },
} satisfies Record<string, ReportCase>
