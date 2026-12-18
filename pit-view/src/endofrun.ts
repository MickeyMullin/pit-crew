// src/endofrun.ts
// the end-of-run decision point (section 18 of DESIGN.md): whether a run that ended with a result finished or is asking the owner something. The existing check is the launcher's judge, which reads result.json's own status; the gate may ask the decision model first, and only with shadow off and a confident answer that differs is the run judged again on the model's reading
import type { Decider } from './decisions.ts'
import { endOfRunQuestion } from './decisions.ts'
import type { Judgement, RunResultJson } from './launcher.ts'

// what the judge's status says, as the question's labels: asking for a run waiting on an answer, finished for one done, and nothing to compare for any other end
export const endOfRunLabel = (judgement: Judgement): string | null => judgement.status === 'needsInput' ? 'asking' : judgement.status === 'done' ? 'finished' : null

// whether a judgement is one the end-of-run point asks about: a run whose result said done or needsInput and was judged one of the two
export const asksEndOfRun = (judgement: Judgement): boolean => judgement.result !== null && endOfRunLabel(judgement) !== null

export type EndOfRunInput = {
  decide: Decider
  // the run, in Pit View's own words: its repository, PR, and command
  subject: string
  // the end of the session's output, the same kind of tail the stall check reads
  tail: string
  judgement: Judgement
  // the judge again, on a result whose status the decision model's answer changed
  rejudge: (value: RunResultJson) => Judgement
}

// the judgement the run settles with. A model answer that agrees with the judge, or one not used, leaves the judgement exactly as it was; a used answer that differs makes the result's status the model's reading, with a question that says where it came from when it reads the run as asking, and judges that result again, so every other rule of the judge (a report that must exist, an unattended run that cannot ask) still applies
export const decideEndOfRun = ({ decide, subject, tail, judgement, rejudge }: EndOfRunInput): Promise<Judgement> => decide({
  point: 'endOfRun',
  subject,
  state: tail === '' ? '(the session wrote no output)' : tail,
  asked: endOfRunQuestion,
  existing: async () => judgement,
  labelOf: endOfRunLabel,
  fromModel: (label, confidence) => {
    const result = judgement.result
    if (result === null || label === endOfRunLabel(judgement)) return judgement
    const asking = label === 'asking'
    const question = `The decision model read the end of this session as a question for you (confidence ${confidence.toFixed(2)}); its last output is in the run's log.`
    return rejudge({ ...result, status: asking ? 'needsInput' : 'done', question: asking ? question : null } as RunResultJson)
  },
})
