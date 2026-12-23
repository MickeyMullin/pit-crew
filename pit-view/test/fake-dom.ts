// test/fake-dom.ts
// a small stand-in for the browser's document, enough for the real public/drawer.ts and public/settings.ts to run under Node: elements with attributes, children, text, form values, events, focus, and the few selectors those files use. It is strict on purpose: a selector or call it does not know throws, so a test cannot pass by the fake quietly ignoring something the page does

type Listener = (event: FakeEvent) => void
export type FakeEvent = { type: string, target: FakeElement, preventDefault: () => void, stopPropagation: () => void, defaultPrevented: boolean, key?: string, button?: number, repeat: boolean }
export type FakeText = { textNode: true, data: string, textContent: string, parentNode: FakeElement | null }
type Child = FakeElement | FakeText
type Compound = { tag: string | null, id: string | null, classes: string[], attrs: [string, string | null][], nth: number | null }

export type FakeElement = {
  tag: string
  // the tag in capitals, as a browser's tagName reads for HTML
  readonly tagName: string
  doc: FakeDocument
  parentNode: FakeElement | null
  // the parent element, which in the fake is always the parent node
  readonly parentElement: FakeElement | null
  childNodes: Child[]
  children: FakeElement[]
  firstElementChild: FakeElement | null
  id: string
  className: string
  // the class attribute as a list, as far as the page uses it
  readonly classList: { contains: (name: string) => boolean, toggle: (name: string, force?: boolean) => boolean }
  value: string
  checked: boolean
  hidden: boolean
  disabled: boolean
  title: string
  placeholder: string
  dataset: Record<string, string | undefined>
  textContent: string
  // the element as markup, attributes in the order first set, for comparing a whole part of the page before and after; text is written as it is, unescaped
  readonly outerHTML: string
  isConnected: boolean
  scrollTop: number
  selectionStart: number
  selectionEnd: number
  // custom properties only, as set and removed; one never set reads as ''
  style: { colorScheme: string, setProperty: (name: string, value: string) => void, removeProperty: (name: string) => void, getPropertyValue: (name: string) => string }
  // the fake has no layout, so a test that needs a rectangle replaces this
  getBoundingClientRect: () => { height: number, width: number, left: number, top?: number, bottom?: number }
  prepend: (...nodes: (Child | string)[]) => void
  setAttribute: (name: string, value: string) => void
  getAttribute: (name: string) => string | null
  removeAttribute: (name: string) => void
  // sets the attribute empty when force is true, removes it when false, and flips it with no force; answers whether it is now present
  toggleAttribute: (name: string, force?: boolean) => boolean
  appendChild: <T extends Child>(node: T) => T
  append: (...nodes: (Child | string)[]) => void
  replaceChildren: (...nodes: (Child | string)[]) => void
  insertBefore: (node: FakeElement, before: FakeElement | null) => void
  remove: () => void
  replaceWith: (node: FakeElement) => void
  contains: (other: FakeElement | null) => boolean
  addEventListener: (type: string, listener: Listener) => void
  // the event's key, for a keydown, and whether the key is being held, false unless given; the event reaches the element's own listeners, then those of every element above it and the document's, as a browser's bubbling does, until one stops it. It answers whether the default was prevented
  dispatch: (type: string, init?: { key?: string, button?: number, repeat?: boolean }) => boolean
  // the nearest element, this one included, that the selector matches
  closest: (selector: string) => FakeElement | null
  focus: (options?: { preventScroll?: boolean }) => void
  setSelectionRange: (start: number, end: number) => void
  select: () => void
  scrollIntoView: (options?: { block?: string }) => void
  // how many times it was scrolled into view, and with which block
  scrolled: { block: string | null }[]
  matches: (compound: Compound) => boolean
  // the event reaches this element's own listeners, for dispatch
  hear: (event: FakeEvent) => void
  querySelector: (selector: string) => FakeElement | null
  querySelectorAll: (selector: string) => FakeElement[]
}

export type FakeDocument = {
  documentElement: FakeElement
  body: FakeElement
  activeElement: FakeElement | null
  // whether the last focus() asked the browser not to scroll to the element
  focusKeptScroll: boolean
  title: string
  createElement: (tag: string) => FakeElement
  createElementNS: (namespace: string, tag: string) => FakeElement
  createTextNode: (text: string) => FakeText
  getElementById: (id: string) => FakeElement | null
  querySelector: (selector: string) => FakeElement | null
  querySelectorAll: (selector: string) => FakeElement[]
  addEventListener: (type: string, listener: Listener) => void
  // the text a drag selected, for the code that reads it; a test replaces it
  getSelection: () => { isCollapsed: boolean, containsNode: (node: FakeElement, partly?: boolean) => boolean } | null
  hear: (event: FakeEvent) => void
  settleFocus: () => void
  loadPage: (html: string) => void
}

const kebab = (name: string): string => name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)


const parseCompound = (selector: string): Compound => {
  const found: Compound = { tag: null, id: null, classes: [], attrs: [], nth: null }
  let rest = selector
  const tag = /^[a-z][a-z0-9]*/i.exec(rest)
  if (tag !== null) {
    found.tag = tag[0].toLowerCase()
    rest = rest.slice(tag[0].length)
  }
  while (rest !== '') {
    const id = /^#([\w-]+)/.exec(rest)
    const cls = /^\.([\w-]+)/.exec(rest)
    const attr = /^\[([\w-]+)(?:="([^"]*)")?\]/.exec(rest)
    const nth = /^:nth-of-type\((\d+)\)/.exec(rest)
    const hit = id ?? cls ?? attr ?? nth
    if (hit === null) throw new Error(`the fake document does not know the selector ${selector}`)
    if (id !== null) found.id = id[1] as string
    else if (cls !== null) found.classes.push(cls[1] as string)
    else if (attr !== null) found.attrs.push([attr[1] as string, attr[2] ?? null])
    else if (nth !== null) found.nth = Number(nth[1])
    rest = rest.slice(hit[0].length)
  }
  return found
}

// a selector as its alternatives, each a chain of compounds joined by descendant spaces; a comma or a space inside an attribute's brackets separates nothing
const parseSelector = (selector: string): Compound[][] =>
  (selector.match(/(?:\[[^\]]*\]|[^,])+/g) ?? []).map((part) => (part.trim().match(/(?:\[[^\]]*\]|\S)+/g) ?? []).map(parseCompound))

// whether the chain's last compound is this element and each earlier one is an element above the one after it
const chainMatches = (element: FakeElement, chain: readonly Compound[]): boolean => {
  const last = chain.at(-1)
  if (last === undefined || !element.matches(last)) return false
  if (chain.length === 1) return true
  for (let at = element.parentNode; at !== null; at = at.parentNode) if (chainMatches(at, chain.slice(0, -1))) return true
  return false
}

const isText = (node: Child): node is FakeText => 'textNode' in node

// what instanceof HTMLElement, HTMLTextAreaElement, and HTMLFieldSetElement ask about, answered for the fake's elements
const everyElement = new WeakSet<object>()
const everyTextArea = new WeakSet<object>()
const everyFieldSet = new WeakSet<object>()

const makeText = (data: string): FakeText => {
  const node: FakeText = { textNode: true, data, parentNode: null, get textContent() {
    return node.data
  }, set textContent(text: string) {
    node.data = text
  } }
  return node
}

const makeElement = (doc: FakeDocument, tag: string): FakeElement => {
  const attrs = new Map<string, string>()
  const listeners = new Map<string, Listener[]>()
  const live: { value?: string, checked?: boolean } = {}
  const styles = new Map<string, string>()
  const flag = (name: string): boolean => attrs.has(name)
  const setFlag = (name: string, on: boolean): void => {
    if (on) attrs.set(name, '')
    else attrs.delete(name)
  }
  const adopt = (node: Child | string): Child => {
    const made = typeof node === 'string' ? makeText(node) : node
    if (made.parentNode !== null) made.parentNode.childNodes = made.parentNode.childNodes.filter((child) => child !== made)
    made.parentNode = element
    return made
  }
  const matches = (compound: Compound): boolean => {
    if (compound.tag !== null && compound.tag !== element.tag) return false
    if (compound.id !== null && compound.id !== element.id) return false
    const classes = element.className.split(/\s+/)
    if (compound.classes.some((name) => !classes.includes(name))) return false
    for (const [name, value] of compound.attrs) {
      const have = attrs.get(name)
      if (have === undefined || (value !== null && have !== value)) return false
    }
    if (compound.nth !== null) {
      const same = element.parentNode?.children.filter((sibling) => sibling.tag === element.tag) ?? []
      if (same.indexOf(element) !== compound.nth - 1) return false
    }
    return true
  }
  let scrolled = 0
  const element: FakeElement = {
    tag: tag.toLowerCase(),
    get tagName() {
      return element.tag.toUpperCase()
    },
    doc,
    parentNode: null,
    childNodes: [],
    // as in a browser, an element out of the document has no scroll position to read or set
    get scrollTop() {
      return element.isConnected ? scrolled : 0
    },
    set scrollTop(top: number) {
      if (element.isConnected) scrolled = top
    },
    style: {
      colorScheme: '',
      setProperty: (name, value) => void styles.set(name, value),
      removeProperty: (name) => void styles.delete(name),
      getPropertyValue: (name) => styles.get(name) ?? '',
    },
    getBoundingClientRect: () => ({ height: 0, width: 0, left: 0, top: 0, bottom: 0 }),
    prepend: (...nodes) => {
      element.childNodes.unshift(...nodes.map(adopt))
    },
    selectionStart: 0,
    selectionEnd: 0,
    get children() {
      return element.childNodes.filter((node): node is FakeElement => !isText(node))
    },
    get firstElementChild() {
      return element.children[0] ?? null
    },
    get parentElement() {
      return element.parentNode
    },
    get id() {
      return attrs.get('id') ?? ''
    },
    get className() {
      return attrs.get('class') ?? ''
    },
    set className(text: string) {
      attrs.set('class', text)
    },
    get classList() {
      const names = (): string[] => (attrs.get('class') ?? '').split(/\s+/).filter((name) => name !== '')
      return {
        contains: (name: string) => names().includes(name),
        toggle: (name: string, force?: boolean) => {
          const present = force ?? !names().includes(name)
          attrs.set('class', [...names().filter((other) => other !== name), ...present ? [name] : []].join(' '))
          return present
        },
      }
    },
    // an attribute sets the starting value, as in a browser, until the user or a script changes the property
    get value() {
      return live.value ?? ''
    },
    set value(text: string) {
      live.value = text
    },
    get checked() {
      return live.checked ?? false
    },
    set checked(on: boolean) {
      live.checked = on
    },
    get hidden() {
      return flag('hidden')
    },
    set hidden(on: boolean) {
      setFlag('hidden', on)
    },
    get disabled() {
      return flag('disabled')
    },
    set disabled(on: boolean) {
      setFlag('disabled', on)
    },
    get title() {
      return attrs.get('title') ?? ''
    },
    set title(text: string) {
      attrs.set('title', text)
    },
    get placeholder() {
      return attrs.get('placeholder') ?? ''
    },
    set placeholder(text: string) {
      attrs.set('placeholder', text)
    },
    get dataset() {
      return new Proxy({}, {
        get: (_, name) => typeof name === 'string' ? attrs.get(`data-${kebab(name)}`) : undefined,
        set: (_, name, value) => {
          attrs.set(`data-${kebab(String(name))}`, String(value))
          return true
        },
        deleteProperty: (_, name) => {
          attrs.delete(`data-${kebab(String(name))}`)
          return true
        },
      })
    },
    get textContent() {
      return element.childNodes.map((node) => node.textContent).join('')
    },
    get outerHTML() {
      const open = [element.tag, ...[...attrs].map(([name, value]) => `${name}="${value}"`)].join(' ')
      return `<${open}>${element.childNodes.map((node) => 'textNode' in node ? node.data : node.outerHTML).join('')}</${element.tag}>`
    },
    set textContent(text: string) {
      element.replaceChildren(...(text === '' ? [] : [text]))
    },
    get isConnected() {
      for (let at: FakeElement | null = element; at !== null; at = at.parentNode) if (at === doc.documentElement) return true
      return false
    },
    setAttribute: (name, value) => {
      attrs.set(name, value)
      if (name === 'checked') live.checked = true
      if (name === 'value') live.value = value
    },
    getAttribute: (name) => attrs.get(name) ?? null,
    removeAttribute: (name) => {
      attrs.delete(name)
    },
    toggleAttribute: (name, force) => {
      const present = force ?? !attrs.has(name)
      if (present) attrs.set(name, attrs.get(name) ?? '')
      else attrs.delete(name)
      doc.settleFocus()
      return present
    },
    appendChild: (node) => {
      element.childNodes.push(adopt(node))
      return node
    },
    append: (...nodes) => {
      for (const node of nodes) element.childNodes.push(adopt(node))
    },
    replaceChildren: (...nodes) => {
      for (const child of element.childNodes) child.parentNode = null
      element.childNodes = []
      element.append(...nodes)
      doc.settleFocus()
    },
    insertBefore: (node, before) => {
      const made = adopt(node)
      const at = before === null ? -1 : element.childNodes.indexOf(before)
      if (at < 0) element.childNodes.push(made)
      else element.childNodes.splice(at, 0, made)
    },
    remove: () => {
      if (element.parentNode === null) return
      element.parentNode.childNodes = element.parentNode.childNodes.filter((child) => child !== element)
      element.parentNode = null
      doc.settleFocus()
    },
    replaceWith: (node) => {
      const parent = element.parentNode
      if (parent === null) return
      parent.insertBefore(node, element)
      element.remove()
    },
    contains: (other) => {
      for (let at = other; at !== null; at = at.parentNode) if (at === element) return true
      return false
    },
    addEventListener: (type, listener) => {
      listeners.set(type, [...listeners.get(type) ?? [], listener])
    },
    hear: (event) => {
      for (const listener of listeners.get(event.type) ?? []) listener(event)
    },
    dispatch: (type, init = {}) => {
      let stopped = false
      const event: FakeEvent = { type, target: element, defaultPrevented: false, repeat: false, ...init, stopPropagation: () => {
        stopped = true
      }, preventDefault: () => {
        event.defaultPrevented = true
      } }
      for (let at: FakeElement | null = element; at !== null && !stopped; at = at.parentNode) {
        at.hear(event)
        if (at === doc.documentElement && !stopped) doc.hear(event)
      }
      return event.defaultPrevented
    },
    closest: (selector) => {
      const chains = parseSelector(selector)
      for (let at: FakeElement | null = element; at !== null; at = at.parentNode) {
        const here = at
        if (chains.some((chain) => chainMatches(here, chain))) return here
      }
      return null
    },
    // as in a browser, an element in an inert part of the page cannot take focus
    focus: (options) => {
      if (element.closest('[inert]') !== null) return
      doc.activeElement = element
      doc.focusKeptScroll = options?.preventScroll === true
    },
    setSelectionRange: (start, end) => {
      element.selectionStart = start
      element.selectionEnd = end
    },
    select: () => {
      element.selectionStart = 0
      element.selectionEnd = element.value.length
    },
    scrolled: [],
    scrollIntoView: (options) => {
      element.scrolled.push({ block: options?.block ?? null })
    },
    matches,
    querySelectorAll: (selector) => {
      const chains = parseSelector(selector)
      const found: FakeElement[] = []
      const walk = (parent: FakeElement): void => {
        for (const child of parent.children) {
          if (chains.some((chain) => chainMatches(child, chain))) found.push(child)
          walk(child)
        }
      }
      walk(element)
      return found
    },
    querySelector: (selector) => element.querySelectorAll(selector)[0] ?? null,
  }
  everyElement.add(element)
  if (tag === 'textarea') everyTextArea.add(element)
  if (tag.toLowerCase() === 'fieldset') everyFieldSet.add(element)
  return element
}

export const makeDocument = (): FakeDocument => {
  const heard = new Map<string, Listener[]>()
  const doc: FakeDocument = {
    documentElement: undefined as unknown as FakeElement,
    body: undefined as unknown as FakeElement,
    activeElement: null,
    focusKeptScroll: false,
    title: '',
    createElement: (tag) => makeElement(doc, tag),
    createElementNS: (_namespace, tag) => makeElement(doc, tag),
    createTextNode: makeText,
    getElementById: (id) => doc.documentElement.querySelector(`#${id}`),
    querySelector: (selector) => doc.documentElement.querySelector(selector),
    querySelectorAll: (selector) => doc.documentElement.querySelectorAll(selector),
    addEventListener: (type, listener) => {
      heard.set(type, [...heard.get(type) ?? [], listener])
    },
    getSelection: () => null,
    hear: (event) => {
      for (const listener of heard.get(event.type) ?? []) listener(event)
    },
    // as in a browser, focus falls back to the body when the focused element leaves the page or becomes inert
    settleFocus: () => {
      if (doc.activeElement !== null && (!doc.activeElement.isConnected || doc.activeElement.closest('[inert]') !== null)) doc.activeElement = doc.body
    },
    // puts the elements of a served page's markup that carry an id in the document, each with its own tag and attributes, so the code under test finds the same ids and tags the real page has and throws for one it lacks. Their nesting is not kept
    loadPage: (html) => {
      for (const match of html.matchAll(/<(\w+)((?:\s+[\w-]+(?:="[^"]*")?)*)\s*>(?:([^<]*)<\/\1>)?/g)) {
        const [, tag = '', attributes = '', text = ''] = match
        if (!/\sid="/.test(attributes)) continue
        const element = doc.createElement(tag)
        for (const attribute of attributes.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) element.setAttribute(attribute[1] as string, attribute[2] ?? '')
        if (text !== '') element.textContent = text
        doc.body.appendChild(element)
      }
    },
  }
  doc.documentElement = makeElement(doc, 'html')
  doc.body = makeElement(doc, 'body')
  doc.documentElement.appendChild(doc.body)
  doc.activeElement = doc.body
  return doc
}

// fire runs the listeners the page added to window, such as hashchange, with the hash already set as a browser sets it
export type FakeBrowser = { document: FakeDocument, window: { location: { hash: string, pathname: string, search: string }, fire: (type: string) => void }, restore: () => void }

// installs the fake as the page's globals, with the fetch the test supplies; restore puts back what was there
export const installFakeBrowser = (fetchImpl: typeof fetch, hash = ''): FakeBrowser => {
  const doc = makeDocument()
  const names = ['document', 'Element', 'HTMLElement', 'HTMLTextAreaElement', 'HTMLFieldSetElement', 'window', 'fetch', 'ResizeObserver', 'IntersectionObserver']
  const saved = names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  const set = (name: string, value: unknown): void => {
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
  }
  set('document', doc)
  set('Element', { [Symbol.hasInstance]: (value: unknown) => typeof value === 'object' && value !== null && everyElement.has(value) })
  set('HTMLElement', { [Symbol.hasInstance]: (value: unknown) => typeof value === 'object' && value !== null && everyElement.has(value) })
  set('HTMLTextAreaElement', { [Symbol.hasInstance]: (value: unknown) => typeof value === 'object' && value !== null && everyTextArea.has(value) })
  set('HTMLFieldSetElement', { [Symbol.hasInstance]: (value: unknown) => typeof value === 'object' && value !== null && everyFieldSet.has(value) })
  const windowListeners = new Map<string, Listener[]>()
  const win = {
    // as in a browser, the hash reads with its # whether or not it was written with one
    location: {
      read: hash === '' || hash.startsWith('#') ? hash : `#${hash}`,
      get hash(): string {
        return this.read
      },
      set hash(next: string) {
        this.read = next === '' || next.startsWith('#') ? next : `#${next}`
      },
      pathname: '/',
      search: '',
    },
    // the address a page writes for itself, a path with or without a query
    history: {
      replaceState: (_state: unknown, _title: string, address: string) => {
        const url = new URL(address, 'http://page.test')
        win.location.pathname = url.pathname
        win.location.search = url.search
      },
    },
    addEventListener: (type: string, listener: Listener) => {
      windowListeners.set(type, [...windowListeners.get(type) ?? [], listener])
    },
    fire: (type: string) => {
      const event = { type, target: null, defaultPrevented: false, repeat: false, stopPropagation: () => undefined, preventDefault: () => undefined } as unknown as FakeEvent
      for (const listener of windowListeners.get(type) ?? []) listener(event)
    },
  }
  set('window', win)
  set('fetch', fetchImpl)
  // the page's observers only measure and scroll, which a fake page has none of
  const observer = new Proxy(Object, { construct: () => ({ observe: () => undefined, disconnect: () => undefined }) })
  set('ResizeObserver', observer)
  set('IntersectionObserver', observer)
  return {
    document: doc,
    window: win,
    restore: () => {
      for (const [name, descriptor] of saved) {
        if (descriptor === undefined) delete (globalThis as Record<string, unknown>)[name]
        else Object.defineProperty(globalThis, name, descriptor)
      }
    },
  }
}

// what a person does to a control: each change the page listens for, after the property a browser would already have set
export const tick = (box: FakeElement): void => {
  box.checked = !box.checked
  box.dispatch('change')
}

export const typeInto = (field: FakeElement, text: string): void => {
  field.value = text
  field.dispatch('input')
}

export const press = (button: FakeElement): void => {
  button.dispatch('click')
}
