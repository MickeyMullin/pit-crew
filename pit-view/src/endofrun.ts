// src/endofrun.ts
// the end-of-run decision point (section 18 of DESIGN.md): whether a run that ended with a result finished or is asking the owner something. With a decision model set, the gate asks it first and uses the Haiku check (src/decisioncheck.ts) alongside it in shadow mode and as its fallback when the model is below confidence or errors. When the chosen reading differs from result.json's status, the run is judged again on that reading
import type { Check } from './decisionlog.ts'
import type { Decider } from './decisions.ts'
import { endOfRunQuestion } from './decisions.ts'
import type { Judgement, RunResultJson } from './launcher.ts'

// what the judge's status says, as the question's labels: asking for a run waiting on an answer, finished for one done, and nothing to compare for any other end
export const endOfRunLabel = (judgement: Judgement): string | null => judgement.status === 'needsInput' ? 'asking' : judgement.status === 'done' ? 'finished' : null

// whether a judgement is one the end-of-run point asks about: a run whose result said done or needsInput and was judged one of the two
export const asksEndOfRun = (judgement: Judgement): boolean => judgement.result !== null && endOfRunLabel(judgement) !== null

export type EndOfRunInput = {
  decide: Decider
  // the existing check (Haiku, src/decisioncheck.ts), run alongside the model in shadow and on low confidence or error with shadow off
  check: Check
  // the run, in Pit View's own words: its repository, PR, and command
  subject: string
  // the end of the session's output, the same kind of tail the stall check reads
  tail: string
  judgement: Judgement
  // the judge again, on a result whose status the chosen reading changed
  rejudge: (value: RunResultJson) => Judgement
}

// the judgement the run settles with. A reading that agrees with the judge, or a check that gave no answer, leaves the judgement exactly as it was; a reading that differs sets the result's status to it, with a question naming where it came from when it reads the run as asking, and judges that result again, so every other rule of the judge (a report that must exist, an unattended run that cannot ask) still applies
export const decideEndOfRun = async ({ decide, check, subject, tail, judgement, rejudge }: EndOfRunInput): Promise<Judgement> => {
  const state = tail === '' ? '(the session wrote no output)' : tail
  const apply = (label: string | null, question: string): Judgement => {
    const result = judgement.result
    if (result === null || label === null || label === endOfRunLabel(judgement)) return judgement
    const asking = label === 'asking'
    return rejudge({ ...result, status: asking ? 'needsInput' : 'done', question: asking ? question : null } as RunResultJson)
  }
  const settled = await decide<{ label: string | null, judgement: Judgement }>({
    point: 'endOfRun',
    subject,
    state,
    asked: endOfRunQuestion,
    existing: async () => {
      const label = await check(endOfRunQuestion, state)
      return { label, judgement: apply(label, "The end-of-run check read the end of this session as a question for you; its last output is in the run's log.") }
    },
    labelOf: (value) => value.label,
    fromModel: (label, confidence) => ({
      label,
      judgement: apply(label, `The decision model read the end of this session as a question for you (confidence ${confidence.toFixed(2)}); its last output is in the run's log.`),
    }),
  })
  return settled.judgement
}
