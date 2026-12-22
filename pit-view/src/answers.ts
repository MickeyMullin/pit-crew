// src/answers.ts
// the start that gives the owner's answer to a run the context rule does not deliver to, a review of any kind or a relevancy check (section 15 of DESIGN.md, Answers): the command that asked, once more, on the runner and model it ran on. The launcher resumes the session that asked, or starts a new one, and tells it the answer either way. Pure
import type { Run } from './cache.ts'
import { answerWords } from './context.ts'
import type { DeliveredAnswer } from './deliverystore.ts'
import { extraInstructionsFlag, isTandemRun, reviewInstructions, withExtraInstructions } from './launcher.ts'
import type { SecondaryChoice, StartRequest } from './launcher.ts'
import type { ModelRole, ModelSource } from './models.ts'

// a role as a start's choice names it: the entry the run recorded, whatever the settings say now
const chosen = (role: ModelRole): { source: ModelSource, notice: null, id: string | null, provider: string } =>
  ({ source: role.choice === 'slot' || role.choice === 'fallback' ? role.choice : 'override', notice: null, id: role.id, provider: role.provider })

export const answerRequest = (run: Run, answer: DeliveredAnswer, head: string): StartRequest & { number: number } => {
  const words = answerWords(answer)
  const roles: readonly ModelRole[] = run.models?.roles ?? []
  const base = { repo: run.repo, number: run.number, command: run.command, args: run.args.filter((arg) => arg !== extraInstructionsFlag), label: run.label, answers: { runId: run.id, words } }
  if (isTandemRun(run.args)) {
    // its reviewers and its consolidator read the answer in the review's instructions, the one text all of them are given; and each reviewer keeps the model its first attempt ran on, while that is on record
    const { extraInstructions: earlier } = run
    const kept = earlier?.source === 'review' ? earlier : null
    const reviewer = (slot: number): ModelRole | undefined => roles.find((role) => role.role === 'reviewer' && role.slot === slot && role.attempt === 1 && !role.fallback)
    const [first, second] = [reviewer(1), reviewer(2)]
    const secondary: SecondaryChoice | null = second === undefined || second.model === null ? null : { ...chosen(second), runner: second.runner, model: second.model }
    return {
      ...withExtraInstructions({
        ...base, head,
        ...(first === undefined ? {} : { choice: { ...chosen(first), model: first.model, runner: first.runner, ...(secondary === null ? {} : { secondary }) } }),
      }, reviewInstructions(kept?.standing ?? '', [kept?.special ?? '', words].filter((text) => text !== '').join('\n\n'))),
      number: run.number,
    }
  }
  const [role] = roles
  const picked = role === undefined || role.runner !== run.runner ? {} : { choice: { ...chosen(role), model: role.model }, ...((run.runner === 'hermes' || run.runner === 'agy') && role.id !== null ? { model: role.id } : {}) }
  return { ...withExtraInstructions({ ...base, runner: run.runner, ...picked }, run.extraInstructions), number: run.number }
}
