/**
 * Delete workspace — end to end.
 *
 * Drives the REAL application (src/index.tsx), bundled, through `app.fetch`
 * against a real SQLite built from the migration files:
 *
 *   1. only the owner (or the organization's owner) may delete; not admins, not AI tools
 *   2. the typed name must match, checked on the server
 *   3. someone's only workspace cannot be deleted
 *   4. a delete removes the workspace, its artifacts, files, collections,
 *      share links and invitations, and is audited
 *   5. other workspaces are untouched
 *   6. the management screen says who may delete
 *
 * Run: node scripts/test-workspace-delete.mjs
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
  outfile: '/tmp/build/app-wd.mjs'
})
const { default: app } = await import(pathToFileURL('/tmp/build/app-wd.mjs').href)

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
    r2.set(key, { bytes: value, type: opts.httpMetadata?.contentType })
  },
  async get(key) {
    const o = r2.get(key)
    return o ? { body: new Response(o.bytes).body, httpMetadata: { contentType: o.type }, size: o.bytes.byteLength } : null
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
const env = { DB: db, R2, APP_NAME: 'artifactry', MAX_UPLOAD_BYTES: '5000000', APP_ORIGIN: APP }

const people = [
  ['usr_o', 'owner@acme.test'],
  ['usr_admin', 'admin@acme.test'],
  ['usr_solo', 'solo@solo.test']
]
for (const [id, email] of people) {
  insert('users', { id, email, email_normalized: email, display_name: id, status: 'ACTIVE', created_at: T, updated_at: T })
}
insert('organizations', {
  id: 'org_a', name: 'Acme', slug: 'acme', plan: 'FREE', max_upload_bytes: 5000000,
  settings_json: '{}', status: 'ACTIVE', created_by: 'usr_o', created_at: T, updated_at: T
})
const workspace = (id, org, owner, type, name) =>
  insert('workspaces', { id, organization_id: org, owner_user_id: owner, workspace_type: type, name, description: null, created_at: T, created_by: owner, archived_at: null })
workspace('ws_a', 'org_a', 'usr_o', 'ORGANIZATION', 'Acme Sales')
workspace('ws_personal', null, 'usr_o', 'PERSONAL', 'My Files')
workspace('ws_solo', null, 'usr_solo', 'PERSONAL', 'Solo')
for (const [id, user, role] of [['om_o', 'usr_o', 'ORG_OWNER'], ['om_admin', 'usr_admin', 'ORG_ADMIN']]) {
  insert('organization_members', { id, organization_id: 'org_a', user_id: user, role, created_at: T, created_by: 'usr_o', status: 'ACTIVE' })
}
for (const [id, ws, user, role] of [
  ['wsm_o', 'ws_a', 'usr_o', 'WORKSPACE_ADMIN'],
  ['wsm_admin', 'ws_a', 'usr_admin', 'WORKSPACE_ADMIN'],
  ['wsm_p', 'ws_personal', 'usr_o', 'WORKSPACE_ADMIN'],
  ['wsm_s', 'ws_solo', 'usr_solo', 'WORKSPACE_ADMIN']
]) {
  insert('workspace_members', { id, workspace_id: ws, user_id: user, role, created_at: T, created_by: 'usr_o', status: 'ACTIVE' })
}

function addArtifact(id, ws, org, owner) {
  insert('artifacts', {
    id, organization_id: org, workspace_id: ws, owner_user_id: owner, title: id, description: null,
    canonical_slug: id, filename: `${id}.txt`, extension: 'txt', mime_type: 'text/plain', size_bytes: 5, checksum: 'x',
    current_version_id: `${id}_v1`, version_count: 1, source_type: 'UPLOAD', source_provider: null, status: 'READY',
    status_detail: null, metadata_json: '{}', created_at: T, updated_at: T, deleted_at: null
  })
  insert('artifact_versions', {
    id: `${id}_v1`, artifact_id: id, version_number: 1, r2_object_key: `k/${id}`, filename: `${id}.txt`,
    mime_type: 'text/plain', extension: 'txt', size_bytes: 5, checksum: 'x', source_type: 'UPLOAD',
    source_provider: null, change_summary: null, extracted_text: 'hello', created_by_user_id: owner,
    created_at: T, deleted_at: null
  })
  r2.set(`k/${id}`, { bytes: new TextEncoder().encode('hello'), type: 'text/plain' })
}
addArtifact('art_a1', 'ws_a', 'org_a', 'usr_o')
addArtifact('art_a2', 'ws_a', 'org_a', 'usr_admin')
addArtifact('art_p', 'ws_personal', null, 'usr_o')
insert('collections', { id: 'col_a', organization_id: 'org_a', workspace_id: 'ws_a', name: 'Deals', created_at: T, updated_at: T })
insert('collection_artifacts', { id: 'ca_1', collection_id: 'col_a', artifact_id: 'art_a1', added_at: T })

const cookies = {}
for (const [user] of people) {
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
const del = (id, user, confirmName) => call(`/api/v1/workspaces/${id}`, { user, method: 'DELETE', body: { confirmName } })

// Share links to an artifact and a collection in ws_a, and one in the personal workspace.
const shareTokens = {}
for (const [key, targetType, targetId] of [['art', 'ARTIFACT', 'art_a1'], ['col', 'COLLECTION', 'col_a'], ['personal', 'ARTIFACT', 'art_p']]) {
  const res = await call('/api/v1/shares', { user: 'usr_o', body: { targetType, targetId, accessType: 'PUBLIC_LINK' } })
  shareTokens[key] = (await data(res)).token
  if (!shareTokens[key]) console.log('share create failed', res.status, JSON.stringify(await json(res)))
}
{
  const res = await call('/api/v1/workspaces/ws_a/invitations', { user: 'usr_o', body: { kind: 'LINK', role: 'VIEWER' } })
  if (res.status !== 201) console.log('invite create failed', res.status, JSON.stringify(await json(res)))
}

// ---------------------------------------------------------------
section('1. Who may delete')
// ---------------------------------------------------------------
{
  let res = await call('/api/v1/workspaces/ws_a/manage', { user: 'usr_o' })
  check('the screen tells the owner they may delete', (await data(res)).workspace?.canDelete === true)
  res = await call('/api/v1/workspaces/ws_a/manage', { user: 'usr_admin' })
  check('…and tells an admin they may not', (await data(res)).workspace?.canDelete === false)

  res = await del('ws_a', 'usr_admin', 'Acme Sales')
  check('an admin cannot delete the workspace', res.status === 403, `got ${res.status}`)
  res = await del('ws_a', undefined, 'Acme Sales')
  check('signed out cannot delete', res.status === 401, `got ${res.status}`)
  res = await del('ws_personal', 'usr_solo', 'My Files')
  check('someone outside it cannot delete it', res.status === 403, `got ${res.status}`)
  check('nothing was archived', q(`SELECT COUNT(*) AS n FROM workspaces WHERE archived_at IS NOT NULL`)[0].n === 0)
}

// ---------------------------------------------------------------
section('2. The typed name must match')
// ---------------------------------------------------------------
{
  for (const typed of [undefined, '', 'acme sales', 'Acme', 'My Files']) {
    const res = await del('ws_a', 'usr_o', typed)
    check(`"${typed ?? '(nothing)'}" is refused`, res.status === 400 && (await json(res)).error === 'CONFIRM_NAME_MISMATCH', JSON.stringify(await json(res)))
  }
  check('nothing was archived', q(`SELECT COUNT(*) AS n FROM workspaces WHERE archived_at IS NOT NULL`)[0].n === 0)
}

// ---------------------------------------------------------------
section('3. Someone\'s only workspace stays')
// ---------------------------------------------------------------
{
  const res = await del('ws_solo', 'usr_solo', 'Solo')
  check('the only workspace cannot be deleted', res.status === 400 && (await json(res)).error === 'LAST_WORKSPACE', JSON.stringify(await json(res)))
  check('…and it is still there', q(`SELECT archived_at FROM workspaces WHERE id='ws_solo'`)[0].archived_at === null)
}

// ---------------------------------------------------------------
section('4. Deleting a shared workspace')
// ---------------------------------------------------------------
{
  let res = await call(`/api/v1/shares/${shareTokens.art}/meta`)
  check('before: the artifact link opens', (await data(res)).status === 'ACTIVE', JSON.stringify(await json(res)))

  res = await del('ws_a', 'usr_o', '  Acme Sales ')
  const d = await data(res)
  check('the owner deletes it with the name typed', res.status === 200 && d.deleted === true, JSON.stringify(await json(res)))
  check('it reports what went', d.artifactsDeleted === 2 && d.collectionsDeleted === 1)
  check('it suggests where to go next', d.nextWorkspaceId === 'ws_personal')
  await Promise.all(pending)

  check('the workspace is archived', q(`SELECT archived_at FROM workspaces WHERE id='ws_a'`)[0].archived_at !== null)
  check('its artifacts are deleted', q(`SELECT COUNT(*) AS n FROM artifacts WHERE workspace_id='ws_a' AND deleted_at IS NULL`)[0].n === 0)
  check('their files are gone from storage', !r2.has('k/art_a1') && !r2.has('k/art_a2'))
  check('their extracted text is gone', q(`SELECT COUNT(*) AS n FROM artifact_versions WHERE artifact_id IN ('art_a1','art_a2') AND extracted_text IS NOT NULL`)[0].n === 0)
  check('they are out of the search index', q(`SELECT COUNT(*) AS n FROM artifact_search WHERE rowid IN (SELECT seq FROM artifacts WHERE workspace_id='ws_a')`)[0].n === 0)
  check('its collections are archived', q(`SELECT archived_at FROM collections WHERE id='col_a'`)[0].archived_at !== null)
  check('share links to it are revoked', q(`SELECT COUNT(*) AS n FROM shares WHERE target_id IN ('art_a1','col_a') AND status='ACTIVE'`)[0].n === 0)
  res = await call(`/api/v1/shares/${shareTokens.art}/meta`)
  check('…so the artifact link no longer opens', (await data(res)).status !== 'ACTIVE', JSON.stringify(await json(res)))
  res = await call(`/api/v1/shares/${shareTokens.col}/meta`)
  check('…nor the collection link', (await data(res)).status !== 'ACTIVE', JSON.stringify(await json(res)))
  check('pending invitations are revoked', q(`SELECT COUNT(*) AS n FROM workspace_invitations WHERE workspace_id='ws_a' AND status='ACTIVE'`)[0].n === 0)
  check('the delete is audited', q(`SELECT COUNT(*) AS n FROM audit_events WHERE action='WORKSPACE_DELETE' AND target_id='ws_a'`)[0].n === 1)

  res = await call('/api/v1/workspaces', { user: 'usr_o' })
  check('it is gone from the owner\'s list', !(await data(res)).workspaces?.some((w) => w.id === 'ws_a'))
  res = await call('/api/v1/workspaces', { user: 'usr_admin' })
  check('…and from the admin\'s', !(await data(res)).workspaces?.some((w) => w.id === 'ws_a'))
  res = await call('/api/v1/artifacts/art_a1', { user: 'usr_o' })
  check('its artifacts cannot be opened', res.status === 403 || res.status === 404, `got ${res.status}`)
  res = await call('/api/v1/workspaces/ws_a/manage', { user: 'usr_o' })
  check('its settings cannot be opened', res.status === 403 || res.status === 404, `got ${res.status}`)
  res = await del('ws_a', 'usr_o', 'Acme Sales')
  check('deleting it again does nothing', res.status === 403 || res.status === 404, `got ${res.status}`)
}

// ---------------------------------------------------------------
section('5. Everything else is untouched')
// ---------------------------------------------------------------
{
  check('the personal workspace is still there', q(`SELECT archived_at FROM workspaces WHERE id='ws_personal'`)[0].archived_at === null)
  check('its artifact and file are still there', q(`SELECT deleted_at FROM artifacts WHERE id='art_p'`)[0].deleted_at === null && r2.has('k/art_p'))
  const res = await call(`/api/v1/shares/${shareTokens.personal}/meta`)
  check('its share link still opens', (await data(res)).status === 'ACTIVE', JSON.stringify(await json(res)))
}

// ---------------------------------------------------------------
section('6. A personal workspace, once it is not the last one')
// ---------------------------------------------------------------
{
  let res = await call('/api/v1/workspaces', { user: 'usr_o', body: { name: 'Second' } })
  check('a second workspace is created', res.status === 201)
  res = await del('ws_personal', 'usr_o', 'My Files')
  check('the personal workspace can now be deleted', res.status === 200, JSON.stringify(await json(res)))
  await Promise.all(pending)
  check('its file is gone', !r2.has('k/art_p'))
  res = await call('/api/v1/workspaces', { user: 'usr_o' })
  const left = (await data(res)).workspaces ?? []
  check('the owner still has a workspace', left.length === 1 && left[0].name === 'Second')
  res = await del(left[0].id, 'usr_o', 'Second')
  check('…which is now the last one, so it stays', res.status === 400 && (await json(res)).error === 'LAST_WORKSPACE')
}

console.log(`\n${passes} passed, ${failures} failed`)
if (failures > 0) {
  console.log('FAILED')
  process.exit(1)
}
console.log('ALL WORKSPACE DELETE CHECKS PASSED')
