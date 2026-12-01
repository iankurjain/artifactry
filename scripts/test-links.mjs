/**
 * Links (URL artifacts) end to end.
 *
 * Drives the REAL application bundle through `app.fetch` against a real SQLite
 * built from the migration files, with the outside web faked by a stub fetch:
 *
 *   1. parsing and normalization (web, internal schemes, share paths, blocked schemes)
 *   2. saving a link: page metadata, favicon and OG image copied, health recorded
 *   3. duplicates in a workspace (normalized), the existing link offered back
 *   4. a link in several collections; other artifacts still move
 *   5. editing: typed title wins over the page, cleared title goes back, notes searchable
 *   6. a new address is a new version and is checked for duplicates
 *   7. health: broken, redirected, refused, unreachable, internal schemes
 *   8. attachments and related artifacts, and lineage left alone
 *   9. permissions: a stranger sees nothing; delete frees the address
 *  10. MCP: save_link (new and duplicate) and get
 *
 * Run: node scripts/test-links.mjs
 */

import { DatabaseSync } from 'node:sqlite'
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

let failures = 0
let passes = 0
function check(name, condition, detail = '') {
  if (condition) {
    passes++
    console.log(`  [PASS] ${name}`)
  } else {
    failures++
    console.log(`  [FAIL] ${name}${detail ? ` — ${detail}` : ''}`)
  }
}
const section = (t) => console.log(`\n=== ${t} ===`)

mkdirSync('/tmp/build', { recursive: true })
await build({
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  mainFields: ['module', 'main'],
  conditions: ['workerd', 'worker', 'import'],
  target: 'es2022',
  jsx: 'automatic',
  jsxImportSource: 'hono/jsx',
  logLevel: 'error',
  entryPoints: ['src/index.tsx'],
  outfile: '/tmp/build/app-links.mjs'
})
const { default: app } = await import(pathToFileURL('/tmp/build/app-links.mjs').href)

await build({
  bundle: true, format: 'esm', platform: 'neutral', mainFields: ['module', 'main'],
  conditions: ['workerd', 'worker', 'import'], target: 'es2022', logLevel: 'error',
  entryPoints: ['src/lib/links.ts'], outfile: '/tmp/build/links-lib.mjs'
})


// ---------------------------------------------------------------
// D1 over node:sqlite, R2 over a Map
// ---------------------------------------------------------------

const sqlite = new DatabaseSync(':memory:')
for (const f of readdirSync('migrations').filter((f) => f.endsWith('.sql')).sort()) {
  sqlite.exec(readFileSync(`migrations/${f}`, 'utf8'))
}
function statement(sql, bound) {
  const exec = () => sqlite.prepare(sql).all(...bound.map((v) => (v === undefined ? null : v)))
  return {
    bind: (...p) => statement(sql, p),
    first: async () => exec()[0] ?? null,
    all: async () => ({ results: exec(), success: true }),
    run: async () => {
      exec()
      return { success: true, meta: {} }
    },
    _exec: exec
  }
}
const db = {
  prepare: (sql) => statement(sql, []),
  batch: async (stmts) => stmts.map((s) => ({ results: s._exec(), success: true })),
  exec: (sql) => sqlite.exec(sql)
}
const insert = (table, row) => {
  const k = Object.keys(row)
  sqlite.prepare(`INSERT INTO ${table} (${k.join(',')}) VALUES (${k.map(() => '?').join(',')})`).run(...k.map((x) => row[x]))
}
const q = (sql, ...p) => sqlite.prepare(sql).all(...p)

const r2 = new Map()
const R2 = {
  async put(key, value, opts = {}) {
    const bytes = value instanceof Uint8Array ? value : new Uint8Array(await new Response(value).arrayBuffer())
    r2.set(key, { bytes, type: opts.httpMetadata?.contentType })
  },
  async get(key) {
    const o = r2.get(key)
    return o
      ? {
          body: new Response(o.bytes).body,
          httpMetadata: { contentType: o.type },
          size: o.bytes.byteLength,
          arrayBuffer: async () => o.bytes.buffer.slice(o.bytes.byteOffset, o.bytes.byteOffset + o.bytes.byteLength),
          text: async () => new TextDecoder().decode(o.bytes)
        }
      : null
  },
  async head(key) {
    return r2.has(key) ? { size: r2.get(key).bytes.byteLength } : null
  },
  async delete(key) {
    r2.delete(key)
  }
}

const T = '2026-01-01T00:00:00.000Z'
const APP = 'https://artifactry.test'
const env = { DB: db, R2, APP_NAME: 'artifactry', MAX_UPLOAD_BYTES: '5000000' }

// Ankur owns Acme; Zed is a stranger with his own organization.
for (const [id, email] of [['usr_a', 'ankur@acme.test'], ['usr_z', 'zed@other.test']]) {
  insert('users', { id, email, email_normalized: email, display_name: id, status: 'ACTIVE', created_at: T, updated_at: T })
}
for (const [id, name, owner] of [['org_a', 'Acme', 'usr_a'], ['org_z', 'Other', 'usr_z']]) {
  insert('organizations', {
    id, name, slug: name.toLowerCase(), plan: 'FREE', max_upload_bytes: 5000000,
    settings_json: '{}', status: 'ACTIVE', created_by: owner, created_at: T, updated_at: T
  })
  insert('organization_members', {
    id: `om_${owner}`, organization_id: id, user_id: owner, role: 'ORG_OWNER', created_at: T, created_by: owner, status: 'ACTIVE'
  })
}
insert('workspaces', {
  id: 'ws_a', organization_id: 'org_a', owner_user_id: 'usr_a', workspace_type: 'ORGANIZATION',
  name: 'Launch', description: null, created_at: T, created_by: 'usr_a', archived_at: null
})
insert('workspaces', {
  id: 'ws_z', organization_id: 'org_z', owner_user_id: 'usr_z', workspace_type: 'ORGANIZATION',
  name: 'Zed', description: null, created_at: T, created_by: 'usr_z', archived_at: null
})

const cookies = {}
for (const user of ['usr_a', 'usr_z']) {
  const token = `session-${user}`
  insert('auth_sessions', {
    id: `ses_${user}`, user_id: user,
    token_hash: createHash('sha256').update(`session:v1:${token}`).digest('hex'),
    created_at: T, expires_at: '2099-01-01T00:00:00.000Z', last_seen_at: T, revoked_at: null, user_agent: null
  })
  cookies[user] = `al_session=${token}`
}

const pending = []
const ctx = { waitUntil(p) { pending.push(p) }, passThroughOnException() {} }
const settle = async () => { while (pending.length) await pending.shift() }
async function call(path, { user, body, method, headers = {} } = {}) {
  const init = { method: method ?? (body ? 'POST' : 'GET'), headers: { ...headers } }
  if (user) init.headers.Cookie = cookies[user]
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json'
    init.body = JSON.stringify(body)
  }
  return app.fetch(new Request(`${APP}${path}`, init), env, ctx)
}
async function json(res) {
  try {
    return await res.clone().json()
  } catch {
    return {}
  }
}
const data = async (res) => (await json(res)).data ?? {}

let rpcId = 0
async function mcp(token, method, params) {
  return call('/api/v1/mcp', {
    method: 'POST',
    headers: { Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` },
    body: { jsonrpc: '2.0', id: ++rpcId, method, ...(params ? { params } : {}) }
  })
}
async function tool(token, name, args) {
  const j = await json(await mcp(token, 'tools/call', { name, arguments: args }))
  return j?.result ?? { isError: true, error: j?.error }
}
const sc = (r) => r?.structuredContent ?? {}

/** A pasted-token connection that reports itself under `clientName`. */
async function connect(user, clientName, integration = 'int_other') {
  const res = await call(`/api/v1/integrations/${integration}/connect`, {
    user,
    body: { scopes: ['artifact.read', 'artifact.write'] }
  })
  const token = (await data(res)).token
  await mcp(token, 'initialize', { protocolVersion: '2025-06-18', clientInfo: { name: clientName, version: '1.0.0' } })
  return token
}


// ---------------------------------------------------------------
// The outside web
// ---------------------------------------------------------------
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13])
const JPG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46])
const pages = new Map()
const page = (url, res) => pages.set(url, res)
const html = (head, status = 200) => () => new Response(`<!doctype html><html><head>${head}</head><body>x</body></html>`, { status, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
const redirect = (to, status = 301) => () => new Response(null, { status, headers: { Location: to } })
const fetched = []
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === 'string' ? input : input.url
  fetched.push(url)
  const handler = pages.get(url)
  if (!handler) throw new TypeError('fetch failed')
  return handler(init)
}

page('https://acme.test/pricing', html(`
  <title>Pricing | Acme</title>
  <meta name="description" content="Plain description">
  <meta property="og:title" content="Acme pricing &amp; plans">
  <meta property="og:description" content="Every plan, compared.">
  <meta property="og:site_name" content="Acme">
  <meta property="og:image" content="/og.jpg">
  <link rel="icon" type="image/svg+xml" href="/icon.svg">
  <link rel="icon" sizes="32x32" href="/favicon-32.png">`))
page('https://acme.test/og.jpg', () => new Response(JPG, { headers: { 'Content-Type': 'image/jpeg' } }))
page('https://acme.test/favicon-32.png', () => new Response(PNG, { headers: { 'Content-Type': 'image/png' } }))
page('https://acme.test/gone', html('<title>Not found</title>', 404))
page('https://acme.test/old', redirect('https://new.acme.test/home'))
page('https://new.acme.test/home', html('<title>New home</title>'))
page('http://acme.test/plain', redirect('https://acme.test/plain/'))
page('https://acme.test/plain/', html('<title>Plain</title>'))
page('https://acme.test/private', html('', 403))
page('https://acme.test/report.pdf', () => new Response('%PDF-1.4', { headers: { 'Content-Type': 'application/pdf' } }))
page('https://acme.test/sneaky', redirect('http://169.254.169.254/latest/meta-data'))
page('https://docs.acme.test/guide', html('<title>Guide</title><meta name="description" content="How to">'))

// ---------------------------------------------------------------
section('1. Parsing and normalization')
// ---------------------------------------------------------------
const links = await import(pathToFileURL('/tmp/build/links-lib.mjs').href)
{
  const p = (v) => { try { return links.parseLinkInput(v) } catch (e) { return { error: e.message } } }
  check('a bare domain is read as https', p('acme.test/pricing').url === 'https://acme.test/pricing')
  check('host and scheme are lowercased, trailing slash and tracking dropped',
    links.normalizeLink('HTTPS://Acme.TEST/Pricing/?utm_source=x&plan=pro#') === 'https://acme.test/Pricing?plan=pro')
  check('the root and the bare host compare equal', links.normalizeLink('https://acme.test/') === links.normalizeLink('https://acme.test'))
  check('a default port is dropped', links.normalizeLink('https://acme.test:443/a') === 'https://acme.test/a')
  check('the path keeps its case', links.normalizeLink('https://acme.test/A') !== links.normalizeLink('https://acme.test/a'))
  check('a notion:// deep link is accepted', p('notion://www.notion.so/Team-Wiki-abc123').scheme === 'notion')
  check('a confluence:// link is accepted and not fetchable', p('confluence://wiki/spaces/ENG').fetchable === false)
  check('a Windows share path is kept as typed', p('\\\\fileserver\\Sales\\Q4\\').url === '\\\\fileserver\\Sales\\Q4')
  check('an smb:// path is accepted', p('smb://fileserver/sales').scheme === 'smb')
  check('a custom deep link is accepted', p('myapp://open?id=42').scheme === 'myapp')
  check('javascript: is refused', Boolean(p('javascript:alert(1)').error))
  check('data: is refused', Boolean(p('data:text/html,<b>x</b>').error))
  check('credentials in a web link are refused', Boolean(p('https://user:pw@acme.test/').error))
  check('words that are not a link are refused', Boolean(p('hello world').error))
  check('an internal host is saved but never fetched', p('http://localhost:3000/admin').fetchable === false)
  check('host:port without a scheme is read as https', p('acme.test:8443/x').url === 'https://acme.test:8443/x')
  check('a hostname starting fc/fd is public, not an IPv6 range', p('https://fcc.gov/').fetchable === true && p('https://fdic.gov').fetchable === true)
  const meta = links.parseHtmlMetadata('<head><title>T</title><meta content="D" name="description"><link rel="shortcut icon" href="/f.ico"></head>', 'https://x.test/a/b')
  check('metadata falls back to <title>, meta description and shortcut icon',
    meta.title === 'T' && meta.description === 'D' && meta.faviconUrl === 'https://x.test/f.ico', JSON.stringify(meta))
  check('an SVG-only site falls back to /favicon.ico',
    links.parseHtmlMetadata('<link rel="icon" href="/i.svg">', 'https://x.test/').faviconUrl === 'https://x.test/favicon.ico')
  check('sniffImage refuses SVG and HTML', links.sniffImage(new TextEncoder().encode('<svg>')) === null)
}

// ---------------------------------------------------------------
section('2. Saving a link reads the page')
// ---------------------------------------------------------------
const save = (user, body) => call('/api/v1/links', { user, body: { workspaceId: 'ws_a', ...body } })
let pricing
{
  const res = await save('usr_a', { url: 'https://acme.test/pricing', notes: 'Use for the Q4 deck', tags: ['pricing'] })
  const out = await data(res)
  pricing = out.artifact?.id
  check('saving a link returns 201', res.status === 201, `${res.status} ${JSON.stringify(out).slice(0, 300)}`)
  check('it is an artifact of type url', out.artifact?.extension === 'url' && out.artifact?.link?.url === 'https://acme.test/pricing')
  check('the page is read after the response', out.artifact?.link?.fetch?.status === 'PENDING')
  await settle()
  const detail = await data(await call(`/api/v1/artifacts/${pricing}`, { user: 'usr_a' }))
  const a = detail.artifact
  check('the title comes from Open Graph, entities decoded', a?.title === 'Acme pricing & plans', a?.title)
  check('the description comes from Open Graph', a?.description === 'Every plan, compared.')
  check('the site name is kept', a?.link?.siteName === 'Acme')
  check('metadata status is OK with a timestamp', a?.link?.fetch?.status === 'OK' && Boolean(a?.link?.fetch?.fetchedAt))
  check('health is Healthy', a?.link?.health?.status === 'HEALTHY' && a?.link?.health?.httpStatus === 200, JSON.stringify(a?.link?.health))
  check('the favicon is served by Artifactry, not the site', a?.link?.faviconUrl === `/api/v1/artifacts/${pricing}/link/favicon`)
  check('the SVG icon was skipped for the PNG one', fetched.includes('https://acme.test/favicon-32.png') && !fetched.includes('https://acme.test/icon.svg'))
  const fav = await call(a.link.faviconUrl, { user: 'usr_a' })
  check('the favicon is a PNG behind the session', fav.status === 200 && fav.headers.get('Content-Type') === 'image/png')
  const og = await call(a.link.imageUrl, { user: 'usr_a' })
  check('the OG image is a JPEG', og.status === 200 && og.headers.get('Content-Type') === 'image/jpeg')
  check('notes are returned', a?.link?.notes === 'Use for the Q4 deck')
  check('the typed tag is confirmed', a?.tags?.includes('pricing'), JSON.stringify(a?.tags))
  const dl = await call(`/api/v1/artifacts/${pricing}/content?download=1`, { user: 'usr_a' })
  const text = await dl.text()
  check('Download gives an internet shortcut', /\[InternetShortcut\]\r\nURL=https:\/\/acme\.test\/pricing/.test(text), text)
  const found = await data(await call('/api/v1/search', { user: 'usr_a', body: { query: 'Q4 deck', workspaceIds: ['ws_a'] } }))
  const hits = (found.results ?? found.artifacts ?? []).map((r) => r.id ?? r.artifactId)
  check('notes are searchable', hits.includes(pricing), JSON.stringify(found).slice(0, 300))
  const byHost = await data(await call('/api/v1/search', { user: 'usr_a', body: { query: 'acme.test', workspaceIds: ['ws_a'] } }))
  check('the address is searchable', (byHost.results ?? byHost.artifacts ?? []).some((r) => (r.id ?? r.artifactId) === pricing))
  const list = await data(await call('/api/v1/artifacts?workspaceId=ws_a', { user: 'usr_a' }))
  const row = list.artifacts?.find((x) => x.id === pricing)
  check('the library list carries the link and its health', row?.link?.health?.status === 'HEALTHY')
  const healthy = await data(await call('/api/v1/artifacts?workspaceId=ws_a&health=healthy', { user: 'usr_a' }))
  check('the list filters by health', healthy.artifacts?.map((x) => x.id).join() === pricing)
}

// ---------------------------------------------------------------
section('3. Duplicates')
// ---------------------------------------------------------------
const cDeck = (await data(await call('/api/v1/collections', { user: 'usr_a', body: { name: 'Q4 deck', workspaceId: 'ws_a' } }))).collection?.id
const cComp = (await data(await call('/api/v1/collections', { user: 'usr_a', body: { name: 'Competitors', workspaceId: 'ws_a' } }))).collection?.id
{
  const res = await save('usr_a', { url: 'HTTPS://ACME.test/pricing/?utm_campaign=x' })
  const out = await json(res)
  check('the same link (normalized) is refused', res.status === 409 && out.error === 'DUPLICATE_LINK', `${res.status} ${JSON.stringify(out)}`)
  check('the existing link is offered back', out.details?.existing?.id === pricing && Array.isArray(out.details?.existing?.collections))
  const preview = await data(await call('/api/v1/links/preview', { user: 'usr_a', body: { url: 'acme.test/pricing', workspaceId: 'ws_a' } }))
  check('preview reports the duplicate without fetching', preview.duplicate?.id === pricing && preview.metadata === null)
  const dup = await data(await call(`/api/v1/links/duplicate?workspaceId=ws_a&url=${encodeURIComponent('https://acme.test/pricing#')}`, { user: 'usr_a' }))
  check('the duplicate check endpoint agrees', dup.duplicate?.id === pricing)
  const other = await call('/api/v1/links', { user: 'usr_z', body: { url: 'https://acme.test/pricing', workspaceId: 'ws_z' } })
  check('another workspace may save the same link', other.status === 201, other.status)
  const fresh = await data(await call('/api/v1/links/preview', { user: 'usr_a', body: { url: 'https://docs.acme.test/guide', workspaceId: 'ws_a' } }))
  check('preview reads a new page', fresh.metadata?.title === 'Guide' && fresh.health?.status === 'HEALTHY' && fresh.duplicate === null)
}

// ---------------------------------------------------------------
section('4. A link can be in several collections')
// ---------------------------------------------------------------
let guide
const memberships = (id) => q('SELECT collection_id FROM collection_artifacts WHERE artifact_id = ? ORDER BY collection_id', id).map((r) => r.collection_id)
{
  const out = await data(await save('usr_a', {
    url: 'https://docs.acme.test/guide', collectionIds: [cDeck, cComp], metadata: { title: 'Guide', description: 'How to' }
  }))
  guide = out.artifact?.id
  check('created inside two collections at once', memberships(guide).length === 2 && out.artifact?.collections?.length === 2)
  check('preview metadata is used straight away', out.artifact?.title === 'Guide')
  await settle()
  check('...and a later read leaves it as the page says', q('SELECT title_source FROM url_artifacts WHERE artifact_id = ?', guide)[0].title_source === 'FETCHED')

  let res = await call(`/api/v1/collections/${cDeck}/artifacts`, { user: 'usr_a', body: { artifactIds: [pricing] } })
  res = await call(`/api/v1/collections/${cComp}/artifacts`, { user: 'usr_a', body: { artifactIds: [pricing] } })
  check('adding an existing link to a second collection keeps the first', memberships(pricing).length === 2, memberships(pricing))
  await call(`/api/v1/collections/${cDeck}/artifacts/${pricing}`, { user: 'usr_a', method: 'DELETE' })
  await call(`/api/v1/collections/${cComp}/artifacts/${pricing}`, { user: 'usr_a', method: 'DELETE' })
  check('removed from its last collection it is an orphan', memberships(pricing).length === 0)
  const still = await data(await call('/api/v1/artifacts?workspaceId=ws_a', { user: 'usr_a' }))
  check('...still in the library', still.artifacts?.some((x) => x.id === pricing))

  const form = new FormData()
  form.append('file', new File(['notes'], 'brief.txt', { type: 'text/plain' }))
  form.append('workspaceId', 'ws_a')
  const up = await data(await app.fetch(new Request(`${APP}/api/v1/artifacts`, { method: 'POST', headers: { Cookie: cookies.usr_a }, body: form }), env, ctx))
  const fileId = up.artifact?.id
  await call(`/api/v1/collections/${cDeck}/artifacts`, { user: 'usr_a', body: { artifactIds: [fileId] } })
  await call(`/api/v1/collections/${cComp}/artifacts`, { user: 'usr_a', body: { artifactIds: [fileId] } })
  check('a file still moves (one collection)', JSON.stringify(memberships(fileId)) === JSON.stringify([cComp]), memberships(fileId))
  globalThis.__fileId = fileId
}

// ---------------------------------------------------------------
section('5. Editing a link')
// ---------------------------------------------------------------
{
  let out = await data(await call(`/api/v1/artifacts/${pricing}/link`, { user: 'usr_a', method: 'PATCH', body: { title: 'Acme pricing (our notes)', notes: 'Compare with Globex' } }))
  check('a typed title is kept', out.artifact?.title === 'Acme pricing (our notes)' && out.artifact?.link?.titleSource === 'USER')
  await call(`/api/v1/artifacts/${pricing}/link/refresh`, { user: 'usr_a', body: {} })
  out = await data(await call(`/api/v1/artifacts/${pricing}`, { user: 'usr_a' }))
  check('a refresh never overwrites a typed title', out.artifact?.title === 'Acme pricing (our notes)')
  const found = await data(await call('/api/v1/search', { user: 'usr_a', body: { query: 'Globex', workspaceIds: ['ws_a'] } }))
  check('edited notes are searchable', (found.results ?? found.artifacts ?? []).some((r) => (r.id ?? r.artifactId) === pricing))
  out = await data(await call(`/api/v1/artifacts/${pricing}/link`, { user: 'usr_a', method: 'PATCH', body: { title: '' } }))
  check('clearing the title goes back to the page title', out.artifact?.title === 'Acme pricing & plans' && out.artifact?.link?.titleSource === 'FETCHED')
  await call(`/api/v1/artifacts/${pricing}`, { user: 'usr_a', method: 'PATCH', body: { description: 'Our summary' } })
  check('the general edit marks a typed description too', q('SELECT description_source FROM url_artifacts WHERE artifact_id = ?', pricing)[0].description_source === 'USER')
  const res = await call(`/api/v1/artifacts/${pricing}/versions`, { user: 'usr_a', body: { filename: 'x.txt', contentText: 'x' } })
  check('uploading a file version onto a link is refused', res.status === 415, res.status)
}

// ---------------------------------------------------------------
section('6. A new address is a new version')
// ---------------------------------------------------------------
{
  let res = await call(`/api/v1/artifacts/${guide}/link`, { user: 'usr_a', method: 'PATCH', body: { url: 'acme.test/pricing' } })
  check('changing to an address already saved is refused', res.status === 409, res.status)
  res = await call(`/api/v1/artifacts/${guide}/link`, { user: 'usr_a', method: 'PATCH', body: { url: 'https://acme.test/old' } })
  const out = await data(res)
  check('the address changes', res.status === 200 && out.urlChanged === true && out.artifact?.link?.url === 'https://acme.test/old')
  check('...as version 2', out.artifact?.versionCount === 2)
  await settle()
  const d = await data(await call(`/api/v1/artifacts/${guide}`, { user: 'usr_a' }))
  check('the old version is kept in history', d.versions?.length === 2 && /Address changed/.test(d.versions?.find((v) => v.versionNumber === 2)?.changeSummary ?? ''))
  check('the new page is read again', d.artifact?.title === 'New home', d.artifact?.title)
}

// ---------------------------------------------------------------
section('7. Link health')
// ---------------------------------------------------------------
const healthOf = async (url) => {
  const res = await save('usr_a', { url })
  const id = (await data(res)).artifact?.id
  await settle()
  return (await data(await call(`/api/v1/artifacts/${id}`, { user: 'usr_a' }))).artifact?.link
}
{
  let l = await healthOf('https://acme.test/gone')
  check('a 404 is Broken', l?.health?.status === 'BROKEN' && l?.health?.httpStatus === 404, JSON.stringify(l?.health))
  check('...and metadata failed gracefully', l?.fetch?.status === 'FAILED' && Boolean(l?.fetch?.detail))
  l = await data(await call(`/api/v1/artifacts/${guide}`, { user: 'usr_a' }))
  check('a redirect to another place is Redirected', l.artifact?.link?.health?.status === 'REDIRECTED' && l.artifact?.link?.health?.finalUrl === 'https://new.acme.test/home', JSON.stringify(l.artifact?.link?.health))
  l = await healthOf('http://acme.test/plain')
  check('an http→https / slash redirect counts as Healthy', l?.health?.status === 'HEALTHY', JSON.stringify(l?.health))
  l = await healthOf('https://acme.test/private')
  check('a 403 is Unknown (may need sign-in), not Broken', l?.health?.status === 'UNKNOWN' && /sign in/.test(l?.health?.detail ?? ''))
  l = await healthOf('https://nowhere.acme.test/')
  check('an unreachable site is Broken', l?.health?.status === 'BROKEN' && /could not be reached/.test(l?.health?.detail ?? ''))
  l = await healthOf('https://acme.test/report.pdf')
  check('a non-HTML link is Healthy, says why nothing was read, and takes its file name', l?.health?.status === 'HEALTHY' && l?.fetch?.status === 'FAILED' && /application\/pdf/.test(l?.fetch?.detail ?? ''))
  l = await healthOf('https://acme.test/sneaky')
  check('a redirect to an internal address is never followed', !fetched.some((u) => u.includes('169.254')) && l?.health?.status === 'BROKEN')
  const before = fetched.length
  l = await healthOf('notion://www.notion.so/Team-Wiki-abc123')
  check('a notion:// link is Unknown with a reason, and nothing is fetched', l?.health?.status === 'UNKNOWN' && l?.fetch?.status === 'SKIPPED' && fetched.length === before)
  l = await healthOf('\\\\fileserver\\Sales\\Q4')
  check('a share path saves and is not checked', l?.scheme === 'unc' && l?.health?.status === 'UNKNOWN')
  const broken = await data(await call('/api/v1/artifacts?workspaceId=ws_a&health=broken', { user: 'usr_a' }))
  check('the broken filter lists only broken links', broken.artifacts?.length >= 2 && broken.artifacts.every((x) => x.link?.health?.status === 'BROKEN'))
  page('https://acme.test/gone', html('<title>Back</title>'))
  const id = broken.artifacts.find((x) => x.link?.url === 'https://acme.test/gone').id
  const re = await data(await call(`/api/v1/artifacts/${id}/link/check`, { user: 'usr_a', body: {} }))
  check('Check now records the recovery', re.artifact?.link?.health?.status === 'HEALTHY')
}

// ---------------------------------------------------------------
section('8. Attachments and related artifacts')
// ---------------------------------------------------------------
{
  const fileId = globalThis.__fileId
  let res = await call(`/api/v1/artifacts/${pricing}/related`, { user: 'usr_a', body: { artifactId: fileId, kind: 'ATTACHMENT' } })
  check('a file can be attached to a link', res.status === 201, res.status)
  res = await call(`/api/v1/artifacts/${pricing}/related`, { user: 'usr_a', body: { artifactId: guide, kind: 'RELATED' } })
  check('another artifact can be related', res.status === 201)
  res = await call(`/api/v1/artifacts/${guide}/related`, { user: 'usr_a', body: { artifactId: pricing, kind: 'RELATED' } })
  check('relating the pair the other way round is the same relation', res.status === 200)
  let d = await data(await call(`/api/v1/artifacts/${pricing}`, { user: 'usr_a' }))
  check('the link lists its attachment and related artifact',
    d.artifact?.related?.attachments?.[0]?.artifactId === fileId && d.artifact?.related?.related?.[0]?.artifactId === guide)
  check('attachments are not lineage', d.artifact?.lineage?.builtFrom?.length === 0 && d.artifact?.lineage?.usedIn?.length === 0)
  const f = await data(await call(`/api/v1/artifacts/${fileId}`, { user: 'usr_a' }))
  check('the file shows what it is attached to', f.artifact?.related?.attachedTo?.[0]?.artifactId === pricing)
  const g = await data(await call(`/api/v1/artifacts/${guide}`, { user: 'usr_a' }))
  check('the related artifact shows the relation too', g.artifact?.related?.related?.[0]?.artifactId === pricing)
  res = await call(`/api/v1/artifacts/${pricing}/related`, { user: 'usr_z', body: { artifactId: fileId, kind: 'RELATED' } })
  check('a stranger cannot relate anything', res.status === 404, res.status)
  const linkId = d.artifact.related.attachments[0].linkId
  res = await call(`/api/v1/artifacts/${pricing}/links/${linkId}`, { user: 'usr_a', method: 'DELETE' })
  d = await data(await call(`/api/v1/artifacts/${pricing}`, { user: 'usr_a' }))
  check('an attachment can be removed', res.status === 200 && d.artifact?.related?.attachments?.length === 0)
}

// ---------------------------------------------------------------
section('9. Permissions and delete')
// ---------------------------------------------------------------
{
  let res = await call(`/api/v1/artifacts/${pricing}`, { user: 'usr_z' })
  check("a stranger cannot open someone else's link", res.status === 404, res.status)
  res = await call(`/api/v1/artifacts/${pricing}/link/favicon`, { user: 'usr_z' })
  check("...nor its favicon", res.status === 404, res.status)
  res = await call(`/api/v1/artifacts/${pricing}/link`, { user: 'usr_z', method: 'PATCH', body: { notes: 'x' } })
  check("...nor edit it", res.status === 404, res.status)
  res = await call(`/api/v1/links/duplicate?workspaceId=ws_a&url=acme.test/pricing`, { user: 'usr_z' })
  check("...nor probe another workspace for duplicates", res.status === 403 || res.status === 404, res.status)
  res = await call(`/api/v1/links`, { user: 'usr_z', body: { url: 'https://example.test/x', workspaceId: 'ws_a' } })
  check("...nor save into it", res.status === 403 || res.status === 404, res.status)
  const keys = q('SELECT favicon_key, og_image_key FROM url_artifacts WHERE artifact_id = ?', pricing)[0]
  res = await call(`/api/v1/artifacts/${pricing}`, { user: 'usr_a', method: 'DELETE' })
  check('the Owner deletes the link', res.status === 200, res.status)
  check('its favicon and image are removed', !r2.has(keys.favicon_key) && !r2.has(keys.og_image_key))
  res = await save('usr_a', { url: 'https://acme.test/pricing' })
  check('the address can be saved again afterwards', res.status === 201, res.status)
}

// ---------------------------------------------------------------
section('10. MCP: save_link and get')
// ---------------------------------------------------------------
{
  const token = await connect('usr_a', 'claude-ai', 'int_claude')
  const listed = (await json(await mcp(token, 'tools/list'))).result?.tools ?? []
  const def = listed.find((t) => t.name === 'save_link')
  check('save_link is listed', Boolean(def))
  check('save_link is annotated as an open-world write (it reads the page)',
    def?.annotations?.readOnlyHint === false && def?.annotations?.destructiveHint === false && def?.annotations?.openWorldHint === true)
  page('https://globex.test/', html('<title>Globex</title><meta name="description" content="Rival">'))
  let r = await tool(token, 'save_link', { url: 'globex.test', workspace: 'Launch', collections: ['Competitors', 'Q4 deck'], notes: 'Main rival', tags: ['competitor'] })
  check('save_link saves and reads the page before answering', r.isError === false && sc(r).title === 'Globex' && sc(r).link?.health === 'healthy', JSON.stringify(r).slice(0, 400))
  check('save_link files into both collections', sc(r).collections?.length === 2, JSON.stringify(sc(r).collections))
  const id = sc(r).artifact_id
  r = await tool(token, 'save_link', { url: 'https://GLOBEX.test', workspace: 'Launch' })
  check('saving it again returns the existing link', r.isError === false && sc(r).duplicate === true && sc(r).artifact_id === id)
  r = await tool(token, 'get', { artifact: id })
  check('get returns the link block', sc(r).link?.url === 'https://globex.test/' && sc(r).link?.notes === 'Main rival')
  r = await tool(token, 'save_link', { url: 'javascript:alert(1)' })
  check('a javascript: link is refused as a tool error', r.isError === true)
  r = await tool(token, 'create_version', { artifact: id, content: 'x', file: 'x.txt' })
  check('create_version on a link is refused with a reason', r.isError === true && /link/i.test(r.content?.[0]?.text ?? ''))
}

console.log(`\n${passes} passed, ${failures} failed`)
if (failures) process.exit(1)
