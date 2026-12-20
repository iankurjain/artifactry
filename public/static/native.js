/**
 * Native app bridge for the iOS and Android apps in mobile/.
 *
 * The apps are a Capacitor shell that loads https://app.artifactry.app, so this
 * is the same page a browser gets. Capacitor injects `window.Capacitor` into
 * the page only inside the app; in a browser `isNativeApp` is false and
 * nothing here runs.
 *
 * The page does not bundle @capacitor/core, so plugins are reached through the
 * bridge's own `nativePromise` / `addListener`, which is what core uses under
 * the hood.
 *
 * What it adds inside the app:
 *   - `html.is-native-app` (+ `is-ios` / `is-android`) for app-only styling
 *   - links that open the app (Universal Links, App Links, artifactry://)
 *     route inside the single-page app instead of reloading it
 *   - "Share to Artifactry" from other apps: a link opens Save a link, text
 *     opens Save HTML or text, a file opens Upload, each prefilled
 *   - Android back button closes an open sheet, then goes back, then leaves
 *   - the launch splash hides as soon as the app has painted
 */

const cap = typeof window !== 'undefined' ? window.Capacitor : undefined

export const isNativeApp = Boolean(cap && typeof cap.isNativePlatform === 'function' && cap.isNativePlatform())
export const nativePlatform = isNativeApp ? cap.getPlatform() : 'web'

const APP_HOSTS = new Set(['app.artifactry.app'])
const URL_PATTERN = /\b(?:https?:\/\/|www\.)[^\s<>"']+/i

function call(plugin, method, options = {}) {
  if (!isNativeApp || typeof cap.nativePromise !== 'function') return Promise.resolve(null)
  return cap.nativePromise(plugin, method, options).catch(() => null)
}

function listen(plugin, eventName, handler) {
  if (!isNativeApp || typeof cap.addListener !== 'function') return
  try {
    cap.addListener(plugin, eventName, (data) => {
      if (data) handler(data)
    })
  } catch {
    // Plugin not in this build of the app: nothing to wire.
  }
}

/**
 * In-app path for a link that opened the app, or null if it is not ours. The
 * query is dropped: no app route reads one, and the router matches paths only.
 */
export function appPathFromUrl(raw) {
  let url
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.protocol === 'artifactry:') {
    // artifactry://a/<id> → host "a", path "/<id>". artifactry://share is the
    // iOS Share Extension's wake-up call, handled by the share plugin.
    if (url.host === 'share') return null
    return `/${url.host}${url.pathname}`.replace(/\/+$/, '') || '/'
  }
  if ((url.protocol === 'https:' || url.protocol === 'http:') && APP_HOSTS.has(url.host)) {
    return url.pathname || '/'
  }
  return null
}

/**
 * What a share from another app should become.
 *   { kind: 'file', files }            → Upload a file
 *   { kind: 'link', url, title }       → Save a link
 *   { kind: 'text', text, title }      → Save HTML or text
 */
export function classifyShare(event) {
  const files = Array.isArray(event?.files) ? event.files.filter((f) => f && f.uri) : []
  if (files.length) return { kind: 'file', files }

  const texts = (Array.isArray(event?.texts) ? event.texts : []).map((t) => String(t ?? '').trim()).filter(Boolean)
  const title = String(event?.title ?? '').trim()
  const joined = texts.join('\n\n')
  if (!joined) return null

  const match = joined.match(URL_PATTERN)
  if (match) {
    let url = match[0].replace(/[).,;:!?\]]+$/, '')
    if (/^www\./i.test(url)) url = `https://${url}`
    // A share that is just a link (plus maybe the page title, which Safari and
    // Chrome send as a second text) is a link. Anything longer is a note that
    // happens to contain one.
    const rest = joined.replace(match[0], '').trim()
    if (!rest || rest.length <= 200) return { kind: 'link', url, title: title || rest }
  }
  return { kind: 'text', text: joined, title }
}

async function sharedFileToFile(shared) {
  const src = typeof cap.convertFileSrc === 'function' ? cap.convertFileSrc(shared.uri) : shared.uri
  const response = await fetch(src)
  if (!response.ok) throw new Error(`Could not read ${shared.name || 'the shared file'}`)
  const blob = await response.blob()
  const name = shared.name || 'shared-file'
  return new File([blob], name, { type: shared.mimeType || blob.type || 'application/octet-stream' })
}

/**
 * Wire the app. `hooks`:
 *   navigate(path)          route inside the SPA
 *   isSignedIn()            true once the shell has a session
 *   onSignedIn(fn)          run fn once the person has signed in
 *   closeSheet()            close the open sheet
 *   hasOpenSheet()          true while a sheet is showing
 *   openUploadSheet(opts)   opts.file preselects a File
 *   openSaveLinkSheet(opts) opts.url / opts.title prefill
 *   openContentSheet(opts)  opts.text / opts.title / opts.filename prefill
 *   toast(message, kind)
 */
export function initNativeApp(hooks) {
  if (!isNativeApp) return

  const root = document.documentElement
  root.classList.add('is-native-app', `is-${nativePlatform}`)

  // Links that opened the app.
  listen('App', 'appUrlOpen', ({ url }) => {
    const path = appPathFromUrl(url)
    if (path) hooks.navigate(path)
  })

  // Android hardware back.
  if (nativePlatform === 'android') {
    listen('App', 'backButton', ({ canGoBack }) => {
      if (hooks.hasOpenSheet()) {
        hooks.closeSheet()
        return
      }
      if (canGoBack && window.history.length > 1) {
        window.history.back()
        return
      }
      void call('App', 'minimizeApp')
    })
  }

  // Shares from other apps. The plugin keeps a cold-start share until this
  // listener exists, so a share that launched the app is not lost. One that
  // arrives before sign-in waits for it.
  let pending = null
  const deliver = async (share) => {
    hooks.closeSheet()
    if (share.kind === 'link') {
      hooks.openSaveLinkSheet({ url: share.url, title: share.title })
      return
    }
    if (share.kind === 'text') {
      hooks.openContentSheet({ text: share.text, title: share.title, filename: 'note.txt' })
      return
    }
    try {
      const file = await sharedFileToFile(share.files[0])
      hooks.openUploadSheet({ file })
      if (share.files.length > 1) {
        hooks.toast(`Only the first of ${share.files.length} files is added. Share the others one at a time.`)
      }
    } catch (error) {
      hooks.toast(error?.message || 'Could not read the shared file', 'error')
    }
  }

  listen('CapacitorShareTarget', 'shareReceived', (event) => {
    const share = classifyShare(event)
    if (!share) return
    if (hooks.isSignedIn()) {
      void deliver(share)
      return
    }
    pending = share
    hooks.toast('Sign in to save what you shared.')
  })

  hooks.onSignedIn(() => {
    if (!pending) return
    const share = pending
    pending = null
    void deliver(share)
  })
}

/** Hide the launch splash once the first screen has painted. */
export function nativeAppReady() {
  if (!isNativeApp) return
  void call('SplashScreen', 'hide', { fadeOutDuration: 200 })
}
