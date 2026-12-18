// src/decisioncheck.ts
// the existing check of the end-of-run, build sizing, and PR link decision points (section 18 of DESIGN.md): the Haiku check #1109 defines for a stall, put the point's own typed question instead. A read-only Claude run on Haiku answers one line whose first word is one of the question's choices. The gate runs it only when it is needed: beside the model in shadow, with shadow off only when the model's answer is below the confidence or errors, and for build sizing and PR links when no decision model is set
import type { Runner } from './github.ts'
import type { PointQuestion } from './decisions.ts'
import { statusCheckModel } from './tandem.ts'

// how long the check may take, as long as a stall's status check
const checkTimeoutMs = 2 * 60_000

// the one question the check is asked: what it may do, the question, its choices with what each means, and the state
export const checkPrompt = (asked: PointQuestion, state: string): string => {
  const { question } = asked
  const choices = question.type === 'choice' ? Object.entries(question.criteria) : question.type === 'noul' ? [['yes', question.criteria.true], ['no', question.criteria.false]] : question.criteria.map((text, index) => [String(index), text])
  return [
    'You are answering one question for a local dashboard. You only read; you change nothing, run nothing, and post nothing.',
    `Question: ${question.instructions}`,
    `Answer with exactly one line that starts with one of these words: ${choices.map(([word]) => word).join(', ')}. After the word, a colon and a few words saying why. What each word means:`,
    ...choices.map(([word, meaning]) => `- ${word}: ${meaning}`),
    '',
    'The state:',
    state,
  ].join('\n')
}

// the label the check's answer names, read from the first word of its first line that is not blank, or null for an answer that names none of the choices
export const checkLabel = (asked: PointQuestion, output: string): string | null => {
  const line = output.split('\n').map((text) => text.trim()).find((text) => text !== '') ?? ''
  const word = /^[*_`"']*([A-Za-z0-9]+)/.exec(line)?.[1]
  if (word === undefined) return null
  const { question, labels } = asked
  const raw = question.type === 'noul' ? (word.toLowerCase() === 'yes' ? 'true' : word.toLowerCase() === 'no' ? 'false' : null) : Object.keys(labels).find((key) => key.toLowerCase() === word.toLowerCase()) ?? null
  return raw === null || !Object.hasOwn(labels, raw) ? null : labels[raw] ?? null
}

// the check over a runner of the claude command: the question goes as the -p prompt (an argument, never through a shell, and it always starts with a fixed word, never a dash), and a run that fails, times out, or answers nothing usable answers null. A prompt that holds the OpenRouter key is never run
export const haikuCheck = (claude: Runner, readKey?: () => Promise<string | null>) => async (asked: PointQuestion, state: string): Promise<string | null> => {
  const prompt = checkPrompt(asked, state)
  if (readKey !== undefined) {
    const key = await readKey().catch(() => null)
    if (key !== null && key.trim() !== '' && (prompt.includes(key) || prompt.includes(key.trim()))) return null
  }
  try {
    const result = await claude(['-p', '--model', statusCheckModel, '--permission-mode', 'plan', '--output-format', 'text', prompt], { signal: AbortSignal.timeout(checkTimeoutMs) })
    return result.code === 0 ? checkLabel(asked, result.stdout) : null
  } catch {
    return null
  }
}
