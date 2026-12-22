import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderFindings, withRenderedFindings } from '../src/findings.ts'

const finding = (body: string) => ({ priority: 'P1' as const, summary: 'Broken release notes', body })
const report = (section: string): string => `# Review\n\n## Summary\n\nOne change.\n\n## Findings\n\n${section}\n\n---\n\n- Merge recommendation: do not merge\n`
// rendered once, checked to be the same rendered again
const render = (text: string, body: string): string => {
  const rendered = withRenderedFindings(text, [finding(body)])
  assert.equal(withRenderedFindings(rendered, [finding(body)]), rendered)
  return rendered
}

test('code in a body is kept as written: ## and --- lines in a fence of either mark, in a list, in a quote, or indented', () => {
  for (const code of [
    '```md\n# Title\n## Section\n---\n***\n```',
    '~~~\n```\n## Section\n---\n~~~',
    '````md\n```\n## Section\n```\n---\n````',
    '- ```yaml\n  ---\n  ## a comment\n  ```',
    '> ```\n> ## Section\n> ---\n> ```',
    'As code:\n\n    ## Section\n    ---',
  ]) {
    const body = `Before.\n\n${code}\n\nAfter.`
    assert.equal(renderFindings([finding(body)]), `**[P1] Broken release notes**\n\n${body}\n`)
    assert.equal(render(report('Old prose.'), body), report(`**[P1] Broken release notes**\n\n${body}`))
  }
})

test('a heading or a rule outside the code of a body still cannot end the section', () => {
  assert.equal(renderFindings([finding('```\n## kept\n```\n## Made level three\n---\nEnd.')]), '**[P1] Broken release notes**\n\n```\n## kept\n```\n### Made level three\nEnd.\n')
})

test('a fence a body leaves open is closed at its end, so it takes in neither the next finding nor the closing notes', () => {
  assert.equal(render(report('Old prose.'), 'See:\n\n```md\n## Section\n---'), report('**[P1] Broken release notes**\n\nSee:\n\n```md\n## Section\n---\n```'))
})

test('a ## heading or a rule in the code of the section replaced does not end it, so none of the old prose is left', () => {
  for (const fence of ['```', '~~~', '````']) {
    const old = `**[P1] Old title**\n\n${fence}md\n## Section\n---\n- Merge recommendation: quoted\n${fence}\n\nOld explanation.`
    assert.equal(render(report(old), 'New.'), report('**[P1] Broken release notes**\n\nNew.'))
  }
})

test('a ## Findings heading quoted in the code of the Summary is not the section', () => {
  const quoted = '# Review\n\n## Summary\n\n```md\n## Findings\n---\n```\n'
  assert.equal(render(`${quoted}\n## Findings\n\nOld.\n\n---\n\nNotes.\n`, 'New.'), `${quoted}\n## Findings\n\n**[P1] Broken release notes**\n\nNew.\n\n---\n\nNotes.\n`)
  assert.equal(render(`${quoted}\n## Verdict\n\nNo.\n`, 'New.'), `${quoted}\n## Findings\n\n**[P1] Broken release notes**\n\nNew.\n\n## Verdict\n\nNo.\n`)
})

test('a fence the old section leaves open does not take in the closing notes', () => {
  assert.equal(render(report('Old:\n\n```md\nquoted'), 'New.'), report('**[P1] Broken release notes**\n\nNew.'))
})

test('a body with a line like the closing notes\' first renders once', () => {
  const body = 'The template writes:\n\n- Merge recommendation: approve\n\nwhatever the findings.'
  assert.equal(render('## Findings\n', body), `## Findings\n\n**[P1] Broken release notes**\n\n${body}\n\n---\n`)
})
