// public/instance.ts
// which instance served the page: a named one, such as dev, is marked in the title and the left panel
import type { PersonView } from '../src/derive.ts'

// pid lets pnpm service:status tell the agent's server from a manual start
// repo and viewer are the ones in effect, for the left panel; viewer is null while gh's account is not known yet
export type InstanceInfo = { name: string, configPath: string, pid: number, loginAgent?: { installed: boolean }, repo?: string, viewer?: PersonView | null }

// the Settings page's line for the optional login agent: whether its plist is installed, with no claim that anything depends on it
export const loginAgentText = (agent: InstanceInfo['loginAgent']): string =>
  agent === undefined ? 'Unknown' : agent.installed ? 'Installed' : 'Not installed'

// the default instance keeps the title as it is; a named one leads with its name
export const instanceTitle = (title: string, name: string): string => name === '' ? title : `${name} · ${title}`

export const loadInstance = async (): Promise<InstanceInfo | null> => {
  try {
    const response = await fetch('/api/instance', { cache: 'no-store' })
    if (!response.ok) return null
    return await response.json() as InstanceInfo
  } catch {
    return null
  }
}

// once per page load: the title and the left panel's badge, which stays hidden for the default instance
export const showInstance = (info: InstanceInfo): void => {
  document.title = instanceTitle(document.title, info.name)
  const badge = document.getElementById('instance')
  if (badge === null) return
  badge.textContent = info.name
  badge.hidden = info.name === ''
}

// the login a page served through the proxy was signed in as, from <meta name="pit-view-signed-in">; null on loopback, which needs no sign-in
export const signedInAs = (doc: Document): string | null =>
  doc.querySelector('meta[name="pit-view-signed-in"]')?.getAttribute('content') ?? null

// Sign out in the account menu, shown only on a signed-in page
export const showSignOut = (doc: Document): void => {
  const login = signedInAs(doc)
  const form = doc.getElementById('sign-out')
  if (form === null || login === null) return
  form.title = `Sign out ${login}`
  form.hidden = false
}

// the release this server is running, from <meta name="pit-view-version">, which the server writes from the top entry of the committed release log; null when it could not read one
export const runningVersion = (doc: Document): string | null =>
  doc.querySelector('meta[name="pit-view-version"]')?.getAttribute('content') ?? null

// that release's key, from <meta name="pit-view-release">, which the server writes beside the version; null without one or when it is not a whole number above 0
export const runningReleaseKey = (doc: Document): number | null => {
  const content = doc.querySelector('meta[name="pit-view-release"]')?.getAttribute('content') ?? ''
  return /^[1-9]\d*$/.test(content) ? Number(content) : null
}

// a release's card on the release notes page, by its key rather than its version, so a day's second entry is told from its first
export const releaseAnchor = (key: number): string => `release-${key}`

// the release notes page at a release's card, or the page's top without a key
export const releaseNotesHref = (key: number | null): string =>
  key === null ? '/release-notes.html' : `/release-notes.html#${releaseAnchor(key)}`

// the left panel's version label, under the page links; a link to the running release's card on the release notes page, it stays hidden without a version
export const showVersion = (doc: Document): void => {
  const version = runningVersion(doc)
  const label = doc.getElementById('version')
  if (label === null || version === null || version === '') return
  label.textContent = version
  label.setAttribute('href', releaseNotesHref(runningReleaseKey(doc)))
  label.title = `Pit View ${version}, the release this server is running. Open the release notes`
  label.hidden = false
}
