// test/ui-pager.test.ts
// the pager every paged table shares (public/pager.ts; section 6 of DESIGN.md, Pager): its page size picker, the size it remembers per browser and table, Previous and Next, and the page a new size leaves the reader on, on the fake document in test/fake-dom.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createPager, defaultPageSize, pageAfterResize, pageSizeKey, pageSizes, readPageSize, writePageSize } from '../public/pager.ts'
import { installFakeBrowser, press } from './fake-dom.ts'
import type { FakeElement } from './fake-dom.ts'

const memory = (start: Record<string, string> = {}): { store: Record<string, string>, storage: () => Pick<Storage, 'getItem' | 'setItem'> } => {
  const store = { ...start }
  return { store, storage: () => ({ getItem: (key) => store[key] ?? null, setItem: (key, value) => { store[key] = value } }) }
}
const blocked = (): never => { throw new Error('invented: storage is blocked') }

test('the sizes are 10, 25, 50, and 100, 25 unless a table of this browser chose another, and each table remembers its own', () => {
  assert.deepEqual([[...pageSizes], defaultPageSize], [[10, 25, 50, 100], 25])
  const { store, storage } = memory()
  assert.equal(readPageSize(storage, 'sessions'), 25)
  assert.equal(writePageSize(storage, 'sessions', 100), true)
  assert.deepEqual([store[pageSizeKey('sessions')], readPageSize(storage, 'sessions'), readPageSize(storage, 'reports')], ['100', 100, 25])
  for (const value of ['7', '500', '', 'all', '25.5']) assert.equal(readPageSize(memory({ [pageSizeKey('sessions')]: value }).storage, 'sessions'), 25, value)
  assert.equal(readPageSize(blocked, 'sessions'), 25)
  assert.equal(writePageSize(blocked, 'sessions', 50), false)
})

test('a new size keeps the first row that was on screen on the page, so the reader is never past the end', () => {
  assert.deepEqual([pageAfterResize(1, 25, 100), pageAfterResize(3, 50, 10), pageAfterResize(6, 10, 25), pageAfterResize(5, 25, 100)], [1, 11, 3, 2])
  for (const total of [1, 10, 11, 99, 101, 1361]) {
    for (const from of pageSizes) {
      for (const to of pageSizes) {
        for (let page = 1; page <= Math.ceil(total / from); page += 1) assert.ok(pageAfterResize(page, from, to) <= Math.ceil(total / to), `${total} ${from} ${to} ${page}`)
      }
    }
  }
})

type Turns = { turned: number[], resized: number[] }

const made = (storage: () => Pick<Storage, 'getItem' | 'setItem'>, turns: Turns) => {
  const pager = createPager({ name: 'sessions', label: 'Pages of sessions', storage, turn: (page) => turns.turned.push(page), resize: (page) => turns.resized.push(page) })
  const root = pager.element as unknown as FakeElement
  return { pager, root, button: (name: string): FakeElement => root.querySelector(`[data-focus-key="sessions-${name}"]`)! }
}

test('the pager shows the picker for any rows, Previous and Next only past one page, and nothing for none', () => {
  const browser = installFakeBrowser((() => Promise.reject(new Error('no request'))) as typeof fetch)
  try {
    const turns: Turns = { turned: [], resized: [] }
    const { pager, root, button } = made(memory().storage, turns)
    browser.document.body.appendChild(root)
    assert.equal(root.hidden, true, 'nothing read yet')
    assert.equal(root.getAttribute('aria-label'), 'Pages of sessions')
    const select = button('size')
    assert.deepEqual([select.value, select.querySelectorAll('option').map((option) => option.textContent)], ['25', ['10', '25', '50', '100']])
    pager.show({ page: 1, pages: 1, total: 4, size: 25 })
    assert.equal(root.hidden, false)
    assert.equal(root.querySelector('.pager-turns')!.hidden, true)
    pager.show({ page: 1, pages: 3, total: 60, size: 25 })
    assert.equal(root.querySelector('.pager-turns')!.hidden, false)
    assert.match(root.textContent, /Page 1 of 3/)
    assert.deepEqual([button('previous').disabled, button('next').disabled], [true, false])
    press(button('previous'))
    press(button('next'))
    assert.deepEqual(turns.turned, [2])
    button('next').focus()
    pager.show({ page: 3, pages: 3, total: 60, size: 25 })
    assert.equal(browser.document.activeElement, button('previous'), 'focus leaves the button that is now off')
    pager.show({ page: 1, pages: 3, total: 60, size: 25 })
    assert.equal(browser.document.activeElement, button('next'))
    pager.show({ page: 1, pages: 1, total: 0, size: 25 })
    assert.equal(root.hidden, true)
    pager.show(null)
    assert.equal(root.hidden, true)
  } finally {
    browser.restore()
  }
})

test('picking a size remembers it, asks for the page holding the first row on screen, and a redraw keeps the same elements', () => {
  const browser = installFakeBrowser((() => Promise.reject(new Error('no request'))) as typeof fetch)
  try {
    const turns: Turns = { turned: [], resized: [] }
    const { store, storage } = memory()
    const { pager, button } = made(storage, turns)
    pager.show({ page: 3, pages: 5, total: 120, size: 25 })
    const select = button('size')
    select.value = '10'
    select.dispatch('change')
    assert.deepEqual([pager.size(), store[pageSizeKey('sessions')], turns.resized], [10, '10', [6]])
    pager.show({ page: 6, pages: 12, total: 120, size: 10 })
    assert.equal(button('size'), select)
    assert.equal(select.value, '10')
  } finally {
    browser.restore()
  }
})

test('with storage blocked the size picked still holds for this page', () => {
  const browser = installFakeBrowser((() => Promise.reject(new Error('no request'))) as typeof fetch)
  try {
    const { pager, button } = made(blocked, { turned: [], resized: [] })
    pager.show({ page: 1, pages: 1, total: 4, size: 25 })
    const select = button('size')
    select.value = '50'
    select.dispatch('change')
    assert.equal(pager.size(), 50)
  } finally {
    browser.restore()
  }
})
