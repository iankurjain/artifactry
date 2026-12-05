/**
 * Links: URL artifacts.
 *
 * A link is an ordinary artifact with extension `url`, so identity, versions,
 * RBAC, sharing, tags, collections, search and audit all work as they do for
 * files. Version 1 stores an internet-shortcut file (Download opens the link);
 * changing the address adds a version. Everything only a link has lives in
 * url_artifacts (migration 0014): the address, notes, what was read from the
 * page, and the link's health.
 *
 *   parseLinkInput   what a person pasted → a storable address, or a reason
 *   normalizeLink    the form two addresses are compared in (duplicates)
 *   inspectLink      one request to the page: health, plus title/description/
 *                    favicon/OG image when asked
 *   createLink       the artifact, its first version and its url_artifacts row
 *   refreshLink      re-reads the page and applies what it found, leaving
 *                    anything a person typed alone
 */

import type { ArtifactRow, Env, Principal } from '../types'
import { all, first, nowIso, run } from './db'
import { forbiddenFetchHost } from './fetchguard'
import { HttpError, badRequest, forbidden, notFound } from './http'
import { prefixed, slugify, ulid } from './ids'
import { checksumOf, deleteObject } from './storage'
import { indexArtifact } from './search'
import { recordAudit } from './audit'
import { mayReadArtifact, mayWriteArtifact } from './handoffs'
import { autoTagArtifact } from './tags'
import { runEmbeddingStage } from './artifacts'

export const LINK_EXTENSION = 'url'
export const LINK_MIME = 'application/internet-shortcut'
export const MAX_URL_LENGTH = 2048
export const MAX_NOTES_LENGTH = 20_000

/** How long a health result counts as fresh before an opened link is re-checked. */
export const HEALTH_STALE_MS = 24 * 60 * 60 * 1000

const FETCH_TIMEOUT_MS = 10_000
const MAX_REDIRECTS = 5
const MAX_HTML_BYTES = 512 * 1024
const MAX_FAVICON_BYTES = 256 * 1024
const MAX_OG_IMAGE_BYTES = 3 * 1024 * 1024
const USER_AGENT = 'Mozilla/5.0 (compatible; ArtifactryLinkCheck/1.0; +https://artifactry.app)'

export type HealthStatus = 'UNKNOWN' | 'HEALTHY' | 'REDIRECTED' | 'BROKEN'
export type FetchStatus = 'PENDING' | 'OK' | 'FAILED' | 'SKIPPED'

export interface UrlArtifactRow {
  artifact_id: string
  workspace_id: string
  url: string
  normalized_url: string
  scheme: string
  host: string | null
  notes: string | null
  title_source: 'FETCHED' | 'USER'
  description_source: 'FETCHED' | 'USER'
  fetched_title: string | null
  fetched_description: string | null
  site_name: string | null
  favicon_key: string | null
  favicon_type: string | null
  og_image_key: string | null
  og_image_type: string | null
  fetch_status: FetchStatus
  fetch_detail: string | null
  fetch_attempted_at: string | null
  fetched_at: string | null
  health_status: HealthStatus
  health_http_status: number | null
  health_final_url: string | null
  health_detail: string | null
  health_checked_at: string | null
  created_at: string
  updated_at: string
  deleted_at: string | null
}

// ---------------------------------------------------------------
// Parsing and normalization
// ---------------------------------------------------------------

export interface ParsedLink {
  /** What is stored and opened. */
  url: string
  /** What duplicates are compared on. */
  normalized: string
  scheme: string
  host: string | null
  /** http(s) on a public host: Artifactry can read the page and check health. */
  fetchable: boolean
}

/** Schemes that run code or embed content rather than point somewhere. */
const BLOCKED_SCHEMES = new Set(['javascript', 'vbscript', 'data', 'blob', 'about', 'view-source', 'filesystem'])

/** Query parameters that only track the click, never change the page. */
const TRACKING_PARAMS = /^(utm_[a-z_]+|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|igshid|_hsenc|_hsmi|yclid)$/i

export class LinkInputError extends Error {}

/**
 * Turns what a person pasted into a storable link. Pragmatic rather than
 * strict: web addresses must parse, other schemes (notion://, slack://,
 * confluence://, file://, smb://, custom deep links) only need a scheme and
 * something after it, and a Windows share path (\\server\share) is kept as
 * typed. A bare "example.com/page" is read as https.
 */
export function parseLinkInput(raw: unknown): ParsedLink {
  if (typeof raw !== 'string') throw new LinkInputError('Enter a link')
  let value = raw.trim()
  if (!value) throw new LinkInputError('Enter a link')
  if (value.length > MAX_URL_LENGTH) throw new LinkInputError(`Links can be at most ${MAX_URL_LENGTH} characters`)
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) throw new LinkInputError('The link contains characters that are not allowed')

  // Windows / SMB share path
  if (/^\\\\[^\\\s]+\\/.test(value)) {
    const trimmed = value.replace(/[\\]+$/, '')
    const host = trimmed.slice(2).split('\\')[0].toLowerCase()
    return {
      url: trimmed,
      normalized: `unc:${trimmed.toLowerCase()}`,
      scheme: 'unc',
      host,
      fetchable: false
    }
  }

  let schemeMatch = /^([a-z][a-z0-9+.-]*):/i.exec(value)
  // "localhost:3000" and "example.com:8080/x" look like a scheme; a bare host does not have dots in a scheme.
  if (schemeMatch && /^[a-z0-9-]+(\.[a-z0-9-]+)+:\d/i.test(value)) schemeMatch = null
  if (!schemeMatch) {
    if (/\s/.test(value) || !/^[^/]+\.[a-z]{2,}([/:?#]|$)/i.test(value)) {
      throw new LinkInputError('That does not look like a link. Include the address, e.g. https://example.com')
    }
    value = `https://${value}`
    schemeMatch = /^([a-z][a-z0-9+.-]*):/i.exec(value)
  }
  const scheme = schemeMatch![1].toLowerCase()
  if (BLOCKED_SCHEMES.has(scheme)) throw new LinkInputError(`${scheme}: links cannot be saved`)

  if (scheme === 'http' || scheme === 'https') {
    let parsed: URL
    try {
      parsed = new URL(value)
    } catch {
      throw new LinkInputError('That web address is not valid')
    }
    if (!parsed.hostname) throw new LinkInputError('That web address has no host')
    if (/\s/.test(value)) throw new LinkInputError('Web addresses cannot contain spaces')
    if (parsed.username || parsed.password) {
      throw new LinkInputError('Links with a username or password in them are not stored. Remove them and save again.')
    }
    return {
      url: parsed.href,
      normalized: normalizeLink(parsed.href),
      scheme,
      host: parsed.hostname.toLowerCase(),
      fetchable: !forbiddenFetchHost(parsed.hostname)
    }
  }

  if (value.length <= scheme.length + 1) throw new LinkInputError('The link has nothing after its scheme')
  let host: string | null = null
  try {
    host = new URL(value).hostname.toLowerCase() || null
  } catch {
    host = null
  }
  return { url: value, normalized: normalizeLink(value), scheme, host, fetchable: false }
}

/**
 * The comparison form of a link. Scheme and host are lowercased, default ports
 * and tracking parameters dropped, and a trailing slash removed; the path,
 * the remaining query and the fragment keep their case and order, since a
 * server or an app may care about them.
 */
export function normalizeLink(url: string): string {
  let parsed: URL | null = null
  try {
    parsed = new URL(url)
  } catch {
    parsed = null
  }
  const scheme = (/^([a-z][a-z0-9+.-]*):/i.exec(url)?.[1] ?? '').toLowerCase()
  if (!parsed || !(scheme === 'http' || scheme === 'https')) {
    // Other schemes: lowercase the scheme (and host when there is one), drop a trailing slash.
    let rest = url.slice(scheme.length + 1)
    if (parsed && parsed.host && rest.startsWith('//')) {
      const after = rest.slice(2)
      const cut = after.search(/[/?#]/)
      const hostPart = cut === -1 ? after : after.slice(0, cut)
      rest = `//${hostPart.toLowerCase()}${cut === -1 ? '' : after.slice(cut)}`
    }
    return `${scheme}:${rest.replace(/\/+$/, '')}`
  }
  const params = [...parsed.searchParams.entries()].filter(([k]) => !TRACKING_PARAMS.test(k))
  const search = params.length ? `?${new URLSearchParams(params).toString()}` : ''
  let path = parsed.pathname
  if (path.length > 1) path = path.replace(/\/+$/, '')
  if (path === '/') path = ''
  const hash = parsed.hash && parsed.hash !== '#' ? parsed.hash : ''
  return `${scheme}://${parsed.host.toLowerCase()}${path}${search}${hash}`
}

/** Whether a stored link may be put in an href. The parser already refuses the rest. */
export function isOpenableScheme(scheme: string): boolean {
  return !BLOCKED_SCHEMES.has(scheme)
}

// ---------------------------------------------------------------
// Reading the page
// ---------------------------------------------------------------

export interface LinkHealth {
  status: HealthStatus
  httpStatus: number | null
  finalUrl: string | null
  detail: string
}

export interface LinkMetadata {
  title: string | null
  description: string | null
  siteName: string | null
  faviconUrl: string | null
  imageUrl: string | null
}

export interface LinkInspection {
  health: LinkHealth
  metadata: LinkMetadata | null
  /** Why no metadata came back, in words for the person. */
  metadataDetail: string | null
}

interface FetchOutcome {
  response: Response | null
  finalUrl: string
  hops: number
  error: string | null
}

/**
 * GET with redirects followed by hand, so every hop is checked against the
 * fetch guard and the chain is visible for health reporting.
 */
async function guardedFetch(url: string, accept: string): Promise<FetchOutcome> {
  let current = url
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const parsed = new URL(current)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return { response: null, finalUrl: current, hops: hop, error: `It redirects to a ${parsed.protocol} address` }
    }
    if (forbiddenFetchHost(parsed.hostname)) {
      return { response: null, finalUrl: current, hops: hop, error: 'It redirects to an internal address' }
    }
    let response: Response
    try {
      response = await fetch(current, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: { Accept: accept, 'User-Agent': USER_AGENT }
      })
    } catch (err) {
      const name = err instanceof Error ? err.name : ''
      const message =
        name === 'TimeoutError' || name === 'AbortError'
          ? `The site did not answer within ${FETCH_TIMEOUT_MS / 1000} seconds`
          : 'The site could not be reached'
      return { response: null, finalUrl: current, hops: hop, error: message }
    }
    const location = response.headers.get('Location')
    if (response.status >= 300 && response.status < 400 && location) {
      await response.body?.cancel().catch(() => {})
      current = new URL(location, current).href
      continue
    }
    return { response, finalUrl: current, hops: hop, error: null }
  }
  return { response: null, finalUrl: current, hops: MAX_REDIRECTS, error: 'It redirects too many times' }
}

/** A redirect that only adds https, www or a trailing slash is not worth flagging. */
function isTrivialRedirect(from: string, to: string): boolean {
  const strip = (u: string) => normalizeLink(u).replace(/^https?:\/\/(www\.)?/, '')
  return strip(from) === strip(to)
}

function classify(outcome: FetchOutcome, original: string): LinkHealth {
  if (!outcome.response) {
    return { status: 'BROKEN', httpStatus: null, finalUrl: outcome.hops ? outcome.finalUrl : null, detail: outcome.error ?? 'The site could not be reached' }
  }
  const code = outcome.response.status
  const finalUrl = outcome.hops ? outcome.finalUrl : null
  if (code === 401 || code === 403 || code === 407 || code === 429) {
    return {
      status: 'UNKNOWN',
      httpStatus: code,
      finalUrl,
      detail:
        code === 429
          ? 'The site asked automated checks to slow down (HTTP 429)'
          : `The site refused an automated check (HTTP ${code}). It may need you to sign in.`
    }
  }
  if (code >= 400) {
    return {
      status: 'BROKEN',
      httpStatus: code,
      finalUrl,
      detail: code === 404 || code === 410 ? `The page is gone (HTTP ${code})` : `The site returned an error (HTTP ${code})`
    }
  }
  if (outcome.hops && !isTrivialRedirect(original, outcome.finalUrl)) {
    return { status: 'REDIRECTED', httpStatus: code, finalUrl, detail: `Now redirects to ${outcome.finalUrl}` }
  }
  return { status: 'HEALTHY', httpStatus: code, finalUrl, detail: `Reachable (HTTP ${code})` }
}

/** Read at most `limit` bytes of a body; null when it is larger and `strict`. */
async function readCapped(response: Response, limit: number, strict: boolean): Promise<Uint8Array | null> {
  if (!response.body) return new Uint8Array(0)
  const declared = Number(response.headers.get('Content-Length') ?? '0')
  if (strict && declared > limit) {
    await response.body.cancel().catch(() => {})
    return null
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (total + value.byteLength > limit) {
      await reader.cancel().catch(() => {})
      if (strict) return null
      chunks.push(value.slice(0, limit - total))
      total = limit
      break
    }
    chunks.push(value)
    total += value.byteLength
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" }

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+|#39);/gi, (match, name: string) => {
    if (name[0] === '#') {
      const code = name[1].toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : match
    }
    return ENTITIES[name.toLowerCase()] ?? match
  })
}

function clean(value: string | null | undefined, max: number): string | null {
  if (!value) return null
  const text = decodeEntities(value).replace(/\s+/g, ' ').trim()
  return text ? text.slice(0, max) : null
}

function attributes(tag: string): Record<string, string> {
  const out: Record<string, string> = {}
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g
  let m: RegExpExecArray | null
  while ((m = re.exec(tag))) out[m[1].toLowerCase()] = m[3] ?? m[4] ?? m[5] ?? ''
  return out
}

function absolute(href: string | null | undefined, base: string): string | null {
  if (!href) return null
  try {
    const url = new URL(decodeEntities(href.trim()), base)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null
  } catch {
    return null
  }
}

/**
 * Title, description, site name, favicon and Open Graph image from the head
 * of an HTML page. Open Graph values win over the plain ones, as they are the
 * ones a site writes for link previews.
 */
export function parseHtmlMetadata(html: string, pageUrl: string): LinkMetadata {
  const headEnd = html.search(/<\/head\s*>/i)
  const head = headEnd > 0 ? html.slice(0, headEnd) : html.slice(0, 200_000)
  const baseHref = /<base\b[^>]*>/i.exec(head)
  const base = absolute(baseHref ? attributes(baseHref[0]).href : null, pageUrl) ?? pageUrl

  const meta: Record<string, string> = {}
  const icons: { href: string; rel: string; sizes: string; type: string }[] = []
  for (const match of head.matchAll(/<(meta|link)\b[^>]*>/gi)) {
    const attrs = attributes(match[0])
    if (match[1].toLowerCase() === 'meta') {
      const key = (attrs.property || attrs.name || attrs.itemprop || '').toLowerCase()
      if (key && attrs.content !== undefined && !(key in meta)) meta[key] = attrs.content
    } else {
      const rel = (attrs.rel || '').toLowerCase()
      if (attrs.href && rel.split(/\s+/).some((r) => r === 'icon' || r === 'apple-touch-icon')) {
        icons.push({ href: attrs.href, rel, sizes: attrs.sizes || '', type: (attrs.type || '').toLowerCase() })
      }
    }
  }
  const titleTag = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(head)

  // Prefer a raster icon around 32px; SVG icons are never fetched.
  const raster = icons.filter((i) => !i.type.includes('svg') && !/\.svg(\?|$)/i.test(i.href))
  const score = (i: (typeof icons)[number]) => {
    const size = parseInt(i.sizes, 10) || (i.rel.includes('apple') ? 180 : 32)
    return Math.abs(size - 32) + (i.rel.includes('apple') ? 50 : 0)
  }
  raster.sort((a, b) => score(a) - score(b))
  const favicon = absolute(raster[0]?.href, base) ?? absolute('/favicon.ico', pageUrl)

  return {
    title: clean(meta['og:title'] || meta['twitter:title'] || titleTag?.[1], 300),
    description: clean(meta['og:description'] || meta['description'] || meta['twitter:description'], 1000),
    siteName: clean(meta['og:site_name'] || meta['application-name'], 120),
    faviconUrl: favicon,
    imageUrl: absolute(meta['og:image:secure_url'] || meta['og:image'] || meta['og:image:url'] || meta['twitter:image'] || meta['twitter:image:src'], base)
  }
}

/**
 * One request to the link: its health, and (when `wantMetadata`) what the
 * page says about itself. Never throws; every failure becomes a health state
 * or a metadataDetail the person can read.
 */
export async function inspectLink(link: Pick<ParsedLink, 'url' | 'scheme' | 'fetchable'>, wantMetadata: boolean): Promise<LinkInspection> {
  if (!(link.scheme === 'http' || link.scheme === 'https')) {
    return {
      health: { status: 'UNKNOWN', httpStatus: null, finalUrl: null, detail: `${link.scheme} links open in their own app, so Artifactry cannot check them` },
      metadata: null,
      metadataDetail: `${link.scheme} links open in their own app, so there is no page for Artifactry to read`
    }
  }
  if (!link.fetchable) {
    return {
      health: { status: 'UNKNOWN', httpStatus: null, finalUrl: null, detail: 'Internal address: Artifactry does not check links on private networks' },
      metadata: null,
      metadataDetail: 'Internal address: Artifactry does not read pages on private networks'
    }
  }

  const outcome = await guardedFetch(link.url, 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5')
  const health = classify(outcome, link.url)
  const response = outcome.response
  if (!response) return { health, metadata: null, metadataDetail: health.detail }
  if (!wantMetadata || !response.ok) {
    await response.body?.cancel().catch(() => {})
    return { health, metadata: null, metadataDetail: response.ok ? null : health.detail }
  }

  const type = (response.headers.get('Content-Type') ?? '').split(';')[0].trim().toLowerCase()
  if (type && type !== 'text/html' && type !== 'application/xhtml+xml') {
    await response.body?.cancel().catch(() => {})
    const name = decodeURIComponent(new URL(outcome.finalUrl).pathname.split('/').pop() ?? '').trim()
    return {
      health,
      metadata: { title: name || null, description: null, siteName: null, faviconUrl: absolute('/favicon.ico', outcome.finalUrl), imageUrl: null },
      metadataDetail: `The link is a ${type} file rather than a web page`
    }
  }

  const bytes = await readCapped(response, MAX_HTML_BYTES, false).catch(() => null)
  if (!bytes) return { health, metadata: null, metadataDetail: 'The page could not be read' }
  const charset = /charset=([^;]+)/i.exec(response.headers.get('Content-Type') ?? '')?.[1]?.trim()
  let html: string
  try {
    html = new TextDecoder(charset || 'utf-8').decode(bytes)
  } catch {
    html = new TextDecoder('utf-8').decode(bytes)
  }
  return { health, metadata: parseHtmlMetadata(html, outcome.finalUrl), metadataDetail: null }
}

const IMAGE_TYPES: Record<string, string> = {
  'image/png': 'image/png',
  'image/jpeg': 'image/jpeg',
  'image/jpg': 'image/jpeg',
  'image/gif': 'image/gif',
  'image/webp': 'image/webp',
  'image/x-icon': 'image/x-icon',
  'image/vnd.microsoft.icon': 'image/x-icon',
  'image/ico': 'image/x-icon',
  'image/bmp': 'image/bmp'
}

/** The image type the bytes really are, or null. Never SVG or anything that is not an image. */
export function sniffImage(bytes: Uint8Array): string | null {
  const b = bytes
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png'
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image/gif'
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp'
  if (b.length >= 4 && b[0] === 0 && b[1] === 0 && (b[2] === 1 || b[2] === 2) && b[3] === 0) return 'image/x-icon'
  if (b.length >= 2 && b[0] === 0x42 && b[1] === 0x4d) return 'image/bmp'
  return null
}

async function fetchImage(url: string, limit: number): Promise<{ bytes: Uint8Array; type: string } | null> {
  const outcome = await guardedFetch(url, 'image/avif,image/webp,image/png,image/*;q=0.8')
  const response = outcome.response
  if (!response) return null
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    return null
  }
  const declared = (response.headers.get('Content-Type') ?? '').split(';')[0].trim().toLowerCase()
  if (declared && !IMAGE_TYPES[declared] && declared !== 'application/octet-stream') {
    await response.body?.cancel().catch(() => {})
    return null
  }
  const bytes = await readCapped(response, limit, true).catch(() => null)
  if (!bytes || !bytes.byteLength) return null
  const type = sniffImage(bytes)
  return type ? { bytes, type } : null
}

// ---------------------------------------------------------------
// Storage
// ---------------------------------------------------------------

function artifactRoot(artifact: Pick<ArtifactRow, 'id' | 'organization_id' | 'owner_user_id' | 'workspace_id'>): string {
  const root = artifact.organization_id ? `org/${artifact.organization_id}` : `personal/${artifact.owner_user_id}`
  return `${root}/workspace/${artifact.workspace_id}/artifact/${artifact.id}`
}

/** The internet-shortcut file Download returns. Opens in a browser on Windows and macOS. */
export function shortcutFile(url: string): Uint8Array {
  return new TextEncoder().encode(`[InternetShortcut]\r\nURL=${url}\r\n`)
}

export function shortcutFilename(link: Pick<ParsedLink, 'host' | 'scheme'>, title?: string | null): string {
  const base = slugify(title || link.host || link.scheme || 'link', 60) || 'link'
  return `${base}.${LINK_EXTENSION}`
}

/**
 * The searchable text of a link: its address, title, description, site and
 * notes. Kept as the current version's extracted text, so the existing FTS
 * and semantic indexes cover links without a separate path.
 */
export function linkText(row: Pick<UrlArtifactRow, 'url' | 'host' | 'notes' | 'site_name' | 'fetched_title' | 'fetched_description'>, artifact: Pick<ArtifactRow, 'title' | 'description'>): string {
  return [
    artifact.title,
    artifact.description,
    row.fetched_title && row.fetched_title !== artifact.title ? row.fetched_title : null,
    row.fetched_description && row.fetched_description !== artifact.description ? row.fetched_description : null,
    row.site_name,
    row.url,
    row.host,
    row.notes
  ]
    .filter(Boolean)
    .join('\n')
}

export async function loadLink(db: D1Database, artifactId: string): Promise<UrlArtifactRow | null> {
  return first<UrlArtifactRow>(db, `SELECT * FROM url_artifacts WHERE artifact_id = ?`, [artifactId])
}

export async function linksFor(db: D1Database, artifactIds: string[]): Promise<Map<string, UrlArtifactRow>> {
  const map = new Map<string, UrlArtifactRow>()
  if (!artifactIds.length) return map
  const rows = await all<UrlArtifactRow>(
    db,
    `SELECT * FROM url_artifacts WHERE artifact_id IN (${artifactIds.map(() => '?').join(',')})`,
    artifactIds
  )
  for (const row of rows) map.set(row.artifact_id, row)
  return map
}

/** Rewrites the current version's text and the search row after any change to a link. */
export async function reindexLink(db: D1Database, artifactId: string): Promise<void> {
  const artifact = await first<ArtifactRow>(db, `SELECT * FROM artifacts WHERE id = ?`, [artifactId])
  const row = await loadLink(db, artifactId)
  if (!artifact || !row || !artifact.current_version_id) return
  await run(db, `UPDATE artifact_versions SET extracted_text = ? WHERE id = ?`, [
    linkText(row, artifact),
    artifact.current_version_id
  ])
  await indexArtifact(db, artifactId)
}

/** The API shape of a link. Image URLs go through Artifactry, never to the site. */
export function presentLink(row: UrlArtifactRow) {
  const base = `/api/v1/artifacts/${encodeURIComponent(row.artifact_id)}/link`
  return {
    url: row.url,
    normalizedUrl: row.normalized_url,
    scheme: row.scheme,
    host: row.host,
    notes: row.notes ?? '',
    siteName: row.site_name,
    faviconUrl: row.favicon_key ? `${base}/favicon` : null,
    imageUrl: row.og_image_key ? `${base}/image` : null,
    titleSource: row.title_source,
    descriptionSource: row.description_source,
    fetchedTitle: row.fetched_title,
    fetchedDescription: row.fetched_description,
    fetch: {
      status: row.fetch_status,
      detail: row.fetch_detail,
      attemptedAt: row.fetch_attempted_at,
      fetchedAt: row.fetched_at
    },
    health: {
      status: row.health_status,
      httpStatus: row.health_http_status,
      finalUrl: row.health_final_url,
      detail: row.health_detail,
      checkedAt: row.health_checked_at
    }
  }
}

// ---------------------------------------------------------------
// Duplicates
// ---------------------------------------------------------------

export interface DuplicateRef {
  id: string
  title: string
  url: string
  /** False when the person cannot open it; then only the fact of the duplicate is told. */
  readable: boolean
}

export class DuplicateLinkError extends HttpError {
  existing: DuplicateRef
  constructor(existing: DuplicateRef) {
    super(
      409,
      'DUPLICATE_LINK',
      existing.readable
        ? `This link is already in the workspace as "${existing.title}"`
        : 'This link is already in the workspace',
      { existing: existing.readable ? existing : { id: null, title: null, url: null, readable: false } }
    )
    this.existing = existing
  }
}

export async function findDuplicate(
  db: D1Database,
  principal: Principal,
  workspaceId: string,
  normalized: string,
  exceptArtifactId: string | null = null
): Promise<DuplicateRef | null> {
  const row = await first<ArtifactRow & { link_url: string }>(
    db,
    `SELECT a.*, ua.url AS link_url FROM url_artifacts ua
       JOIN artifacts a ON a.id = ua.artifact_id AND a.deleted_at IS NULL
      WHERE ua.workspace_id = ? AND ua.normalized_url = ? AND ua.deleted_at IS NULL
        AND ua.artifact_id != ?
      LIMIT 1`,
    [workspaceId, normalized, exceptArtifactId ?? '']
  )
  if (!row) return null
  return { id: row.id, title: row.title, url: row.link_url, readable: mayReadArtifact(principal, row) }
}

// ---------------------------------------------------------------
// Create, update, refresh
// ---------------------------------------------------------------

export interface CreateLinkInput {
  link: ParsedLink
  workspace: { id: string; organization_id: string | null }
  title?: string | null
  description?: string | null
  notes?: string | null
  /** What a preview already read, so the page is not fetched twice. */
  prefetched?: LinkMetadata | null
}

/**
 * Creates the link artifact, its first version (the shortcut file) and its
 * url_artifacts row, refusing a duplicate in the workspace. Returns the new
 * artifact id. Page metadata and health are filled in afterwards by
 * refreshLink, which the caller runs in the background.
 */
export async function createLink(env: Env, principal: Principal, input: CreateLinkInput): Promise<string> {
  const db = env.DB
  const { link, workspace } = input
  const duplicate = await findDuplicate(db, principal, workspace.id, link.normalized)
  if (duplicate) throw new DuplicateLinkError(duplicate)

  const typedTitle = input.title?.trim() ? input.title.trim().slice(0, 200) : null
  const typedDescription = input.description?.trim() ? input.description.trim().slice(0, 2000) : null
  const prefetched = input.prefetched ?? null
  const title = typedTitle ?? prefetched?.title?.slice(0, 200) ?? link.host ?? link.url.slice(0, 200)
  const description = typedDescription ?? prefetched?.description?.slice(0, 2000) ?? null
  const notes = input.notes?.trim() ? input.notes.slice(0, MAX_NOTES_LENGTH) : null

  const artifactId = prefixed('art', ulid())
  const versionId = prefixed('ver', ulid())
  const timestamp = nowIso()
  const isAi = principal.kind === 'AI_GRANT'
  const sourceType = isAi ? 'API' : 'WEB_UPLOAD'
  const sourceProvider = isAi ? (principal.provider ?? 'API') : 'WEB'
  const filename = shortcutFilename(link, title)
  const bytes = shortcutFile(link.url)
  const checksum = await checksumOf(bytes)
  const root = artifactRoot({ id: artifactId, organization_id: workspace.organization_id, owner_user_id: principal.userId!, workspace_id: workspace.id })
  const objectKey = `${root}/version/${versionId}/original`
  await env.R2.put(objectKey, bytes, {
    httpMetadata: { contentType: LINK_MIME, cacheControl: 'private, no-store' },
    customMetadata: { checksum }
  })

  const row = {
    url: link.url,
    host: link.host,
    notes,
    site_name: prefetched?.siteName ?? null,
    fetched_title: prefetched?.title ?? null,
    fetched_description: prefetched?.description ?? null
  }
  const metadata = {
    uploadedVia: isAi ? 'ai-connector' : 'web',
    ...(isAi ? { aiProvenance: { provider: principal.provider ?? 'API', integrationId: principal.integrationId ?? null, createdByUser: principal.userId } } : {})
  }

  try {
    await db.batch([
      db
        .prepare(
          `INSERT INTO artifacts
             (id, organization_id, workspace_id, owner_user_id, title, description, canonical_slug,
              filename, extension, mime_type, size_bytes, checksum, current_version_id, version_count,
              source_type, source_provider, source_client, status, status_detail, metadata_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, 'READY', 'Ready', ?, ?, ?)`
        )
        .bind(
          artifactId, workspace.organization_id, workspace.id, principal.userId, title, description, slugify(title),
          filename, LINK_EXTENSION, LINK_MIME, bytes.byteLength, checksum, versionId,
          sourceType, sourceProvider, principal.clientName ?? null, JSON.stringify(metadata), timestamp, timestamp
        ),
      db
        .prepare(
          `INSERT INTO artifact_versions
             (id, artifact_id, version_number, r2_object_key, filename, mime_type, extension, size_bytes, checksum,
              source_type, source_provider, source_client, change_summary, extracted_text, created_by_user_id, created_at)
           VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Link saved', ?, ?, ?)`
        )
        .bind(
          versionId, artifactId, objectKey, filename, LINK_MIME, LINK_EXTENSION, bytes.byteLength, checksum,
          sourceType, sourceProvider, principal.clientName ?? null, linkText(row, { title, description }), principal.userId, timestamp
        ),
      db
        .prepare(
          `INSERT INTO url_artifacts
             (artifact_id, workspace_id, url, normalized_url, scheme, host, notes, title_source, description_source,
              fetched_title, fetched_description, site_name, fetch_status, fetch_detail, health_status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'UNKNOWN', ?, ?)`
        )
        .bind(
          artifactId, workspace.id, link.url, link.normalized, link.scheme, link.host, notes,
          typedTitle ? 'USER' : 'FETCHED', typedDescription ? 'USER' : 'FETCHED',
          row.fetched_title, row.fetched_description, row.site_name,
          link.fetchable ? 'PENDING' : 'SKIPPED',
          link.fetchable ? null : (await inspectLink(link, false)).metadataDetail,
          timestamp, timestamp
        )
    ])
  } catch (err) {
    await deleteObject(env, objectKey).catch(() => {})
    // Someone saved the same link a moment ago: the unique index caught it.
    const raced = await findDuplicate(db, principal, workspace.id, link.normalized)
    if (raced) throw new DuplicateLinkError(raced)
    throw err
  }

  await indexArtifact(db, artifactId)
  await recordAudit(db, {
    organizationId: workspace.organization_id,
    workspaceId: workspace.id,
    actorUserId: principal.userId,
    actorType: isAi ? 'AI' : 'USER',
    action: 'ARTIFACT_CREATE',
    targetType: 'artifact',
    targetId: artifactId,
    metadata: { kind: 'LINK', scheme: link.scheme, host: link.host, sourceProvider }
  })
  return artifactId
}

/**
 * Re-reads the page (when it can be read) and records health. Metadata
 * replaces only the title and description nobody typed; favicon and OG image
 * are copied into storage so viewing a link never calls the site.
 */
export async function refreshLink(
  env: Env,
  artifactId: string,
  options: { metadata: boolean }
): Promise<UrlArtifactRow | null> {
  const db = env.DB
  const artifact = await first<ArtifactRow>(db, `SELECT * FROM artifacts WHERE id = ? AND deleted_at IS NULL`, [artifactId])
  const row = await loadLink(db, artifactId)
  if (!artifact || !row) return null

  const link = { url: row.url, scheme: row.scheme, fetchable: row.scheme === 'unc' ? false : !(row.host && forbiddenFetchHost(row.host)) }
  const inspection = await inspectLink(link, options.metadata).catch((): LinkInspection => ({
    health: { status: 'BROKEN', httpStatus: null, finalUrl: null, detail: 'The check failed' },
    metadata: null,
    metadataDetail: 'The page could not be read'
  }))
  const timestamp = nowIso()
  const h = inspection.health

  await run(
    db,
    `UPDATE url_artifacts SET health_status = ?, health_http_status = ?, health_final_url = ?, health_detail = ?,
            health_checked_at = ?, updated_at = ? WHERE artifact_id = ?`,
    [h.status, h.httpStatus, h.finalUrl, h.detail, timestamp, timestamp, artifactId]
  )

  if (options.metadata) {
    const meta = inspection.metadata
    if (!(link.scheme === 'http' || link.scheme === 'https') || !link.fetchable) {
      await run(db, `UPDATE url_artifacts SET fetch_status = 'SKIPPED', fetch_detail = ?, fetch_attempted_at = ? WHERE artifact_id = ?`, [
        inspection.metadataDetail,
        timestamp,
        artifactId
      ])
    } else if (!meta || (!meta.title && !meta.description) || inspection.metadataDetail) {
      await run(db, `UPDATE url_artifacts SET fetch_status = 'FAILED', fetch_detail = ?, fetch_attempted_at = ? WHERE artifact_id = ?`, [
        inspection.metadataDetail ?? 'The page has no title or description to read',
        timestamp,
        artifactId
      ])
    }
    if (meta) {
      const root = artifactRoot(artifact)
      const [favicon, image] = await Promise.all([
        meta.faviconUrl ? fetchImage(meta.faviconUrl, MAX_FAVICON_BYTES).catch(() => null) : null,
        meta.imageUrl ? fetchImage(meta.imageUrl, MAX_OG_IMAGE_BYTES).catch(() => null) : null
      ])
      const store = async (img: { bytes: Uint8Array; type: string } | null, name: string) => {
        if (!img) return null
        const key = `${root}/link/${name}`
        await env.R2.put(key, img.bytes, { httpMetadata: { contentType: img.type, cacheControl: 'private, max-age=86400' } })
        return { key, type: img.type }
      }
      const [faviconStored, imageStored] = await Promise.all([store(favicon, 'favicon'), store(image, 'image')])

      // A non-HTML file still lends its name as a title, but counts as not read.
      const gotText = Boolean(meta.title || meta.description) && !inspection.metadataDetail
      await run(
        db,
        `UPDATE url_artifacts SET
            fetched_title = COALESCE(?, fetched_title), fetched_description = COALESCE(?, fetched_description),
            site_name = COALESCE(?, site_name),
            favicon_key = COALESCE(?, favicon_key), favicon_type = COALESCE(?, favicon_type),
            og_image_key = COALESCE(?, og_image_key), og_image_type = COALESCE(?, og_image_type),
            fetch_status = CASE WHEN ? THEN 'OK' ELSE fetch_status END,
            fetch_detail = CASE WHEN ? THEN NULL ELSE fetch_detail END,
            fetch_attempted_at = ?, fetched_at = CASE WHEN ? THEN ? ELSE fetched_at END
          WHERE artifact_id = ?`,
        [
          meta.title, meta.description, meta.siteName,
          faviconStored?.key ?? null, faviconStored?.type ?? null,
          imageStored?.key ?? null, imageStored?.type ?? null,
          gotText ? 1 : 0, gotText ? 1 : 0, timestamp, gotText ? 1 : 0, timestamp,
          artifactId
        ]
      )
      const sets: string[] = []
      const params: unknown[] = []
      if (row.title_source === 'FETCHED' && meta.title) {
        sets.push('title = ?', 'canonical_slug = ?')
        params.push(meta.title.slice(0, 200), slugify(meta.title))
      }
      if (row.description_source === 'FETCHED' && meta.description) {
        sets.push('description = ?')
        params.push(meta.description.slice(0, 2000))
      }
      if (sets.length) {
        await run(db, `UPDATE artifacts SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`, [...params, timestamp, artifactId])
      }
    }
    await reindexLink(db, artifactId)
  }
  return loadLink(db, artifactId)
}

/** After a link is saved: read the page, propose tags from it, refresh the semantic index. */
export async function enrichNewLink(env: Env, principal: Principal, artifactId: string): Promise<void> {
  await refreshLink(env, artifactId, { metadata: true })
  await autoTagArtifact(env, principal, artifactId).catch(() => null)
  const artifact = await first<ArtifactRow>(env.DB, `SELECT * FROM artifacts WHERE id = ?`, [artifactId])
  if (artifact?.current_version_id) await runEmbeddingStage(env, artifactId, artifact.current_version_id).catch(() => null)
}

export interface LinkChanges {
  url?: unknown
  title?: unknown
  description?: unknown
  notes?: unknown
}

/**
 * Applies a person's edits to a link. A new address is a new version (the
 * shortcut file changes) and is checked for duplicates; a cleared title or
 * description goes back to what the page says. Returns whether the address
 * changed, so the caller can re-read the page.
 */
export async function updateLink(
  env: Env,
  principal: Principal,
  artifact: ArtifactRow,
  changes: LinkChanges
): Promise<{ urlChanged: boolean }> {
  const db = env.DB
  if (!mayWriteArtifact(principal, artifact)) throw forbidden('You cannot change this link')
  const row = await loadLink(db, artifact.id)
  if (!row) throw notFound('This artifact is not a link')
  const timestamp = nowIso()
  const fields: string[] = []
  let urlChanged = false

  if (changes.url !== undefined) {
    let link: ParsedLink
    try {
      link = parseLinkInput(changes.url)
    } catch (err) {
      throw badRequest(err instanceof Error ? err.message : 'That link is not valid')
    }
    if (link.url !== row.url) {
      if (link.normalized !== row.normalized_url) {
        const duplicate = await findDuplicate(db, principal, artifact.workspace_id, link.normalized, artifact.id)
        if (duplicate) throw new DuplicateLinkError(duplicate)
      }
      const versionNumber = (artifact.version_count || 1) + 1
      const versionId = prefixed('ver', ulid())
      const bytes = shortcutFile(link.url)
      const checksum = await checksumOf(bytes)
      const objectKey = `${artifactRoot(artifact)}/version/${versionId}/original`
      await env.R2.put(objectKey, bytes, {
        httpMetadata: { contentType: LINK_MIME, cacheControl: 'private, no-store' },
        customMetadata: { checksum }
      })
      const isAi = principal.kind === 'AI_GRANT'
      try {
        await db.batch([
          db
            .prepare(
              `INSERT INTO artifact_versions
                 (id, artifact_id, version_number, r2_object_key, filename, mime_type, extension, size_bytes, checksum,
                  source_type, source_provider, source_client, change_summary, extracted_text, created_by_user_id, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`
            )
            .bind(
              versionId, artifact.id, versionNumber, objectKey, artifact.filename ?? shortcutFilename(link), LINK_MIME, LINK_EXTENSION,
              bytes.byteLength, checksum, isAi ? 'API' : 'WEB_UPLOAD', isAi ? (principal.provider ?? 'API') : 'WEB',
              principal.clientName ?? null, `Address changed from ${row.url}`.slice(0, 500), principal.userId, timestamp
            ),
          db
            .prepare(
              `UPDATE artifacts SET current_version_id = ?, version_count = ?, size_bytes = ?, checksum = ?, updated_at = ? WHERE id = ?`
            )
            .bind(versionId, versionNumber, bytes.byteLength, checksum, timestamp, artifact.id),
          db
            .prepare(
              `UPDATE url_artifacts SET url = ?, normalized_url = ?, scheme = ?, host = ?,
                      fetch_status = ?, fetch_detail = NULL, health_status = 'UNKNOWN', health_http_status = NULL,
                      health_final_url = NULL, health_detail = NULL, health_checked_at = NULL,
                      favicon_key = NULL, favicon_type = NULL, og_image_key = NULL, og_image_type = NULL,
                      site_name = NULL, fetched_title = NULL, fetched_description = NULL, updated_at = ?
                WHERE artifact_id = ?`
            )
            .bind(link.url, link.normalized, link.scheme, link.host, link.fetchable ? 'PENDING' : 'SKIPPED', timestamp, artifact.id)
        ])
      } catch (err) {
        await deleteObject(env, objectKey).catch(() => {})
        const raced = await findDuplicate(db, principal, artifact.workspace_id, link.normalized, artifact.id)
        if (raced) throw new DuplicateLinkError(raced)
        throw err
      }
      urlChanged = true
      fields.push('url')
    }
  }

  const sets: string[] = []
  const params: unknown[] = []
  const linkSets: string[] = []
  const linkParams: unknown[] = []
  if (typeof changes.title === 'string') {
    const title = changes.title.trim()
    if (title) {
      sets.push('title = ?', 'canonical_slug = ?')
      params.push(title.slice(0, 200), slugify(title))
      linkSets.push(`title_source = 'USER'`)
    } else {
      // Back to the page's own title.
      const fallback = (urlChanged ? null : row.fetched_title) ?? row.host ?? row.url
      sets.push('title = ?')
      params.push(fallback.slice(0, 200))
      linkSets.push(`title_source = 'FETCHED'`)
    }
    fields.push('title')
  }
  if (typeof changes.description === 'string') {
    const description = changes.description.trim()
    sets.push('description = ?')
    if (description) {
      params.push(description.slice(0, 2000))
      linkSets.push(`description_source = 'USER'`)
    } else {
      params.push(urlChanged ? null : row.fetched_description)
      linkSets.push(`description_source = 'FETCHED'`)
    }
    fields.push('description')
  }
  if (typeof changes.notes === 'string') {
    linkSets.push('notes = ?')
    linkParams.push(changes.notes.trim() ? changes.notes.slice(0, MAX_NOTES_LENGTH) : null)
    fields.push('notes')
  }
  if (sets.length) {
    await run(db, `UPDATE artifacts SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`, [...params, timestamp, artifact.id])
  }
  if (linkSets.length) {
    await run(db, `UPDATE url_artifacts SET ${linkSets.join(', ')}, updated_at = ? WHERE artifact_id = ?`, [
      ...linkParams,
      timestamp,
      artifact.id
    ])
  }
  if (fields.length) {
    await reindexLink(db, artifact.id)
    await recordAudit(db, {
      organizationId: artifact.organization_id,
      workspaceId: artifact.workspace_id,
      actorUserId: principal.userId,
      actorType: principal.kind === 'AI_GRANT' ? 'AI' : 'USER',
      action: urlChanged ? 'ARTIFACT_VERSION_CREATE' : 'ARTIFACT_UPDATE',
      targetType: 'artifact',
      targetId: artifact.id,
      metadata: { kind: 'LINK', fields }
    })
  }
  return { urlChanged }
}

/** Frees the address for reuse when its artifact is deleted. */
export async function retireLink(db: D1Database, artifactId: string): Promise<void> {
  await run(db, `UPDATE url_artifacts SET deleted_at = ? WHERE artifact_id = ? AND deleted_at IS NULL`, [nowIso(), artifactId]).catch(() => {})
}

/** Links in `artifactIds` whose health is older than `staleMs`, at most `limit`. */
export async function staleLinks(db: D1Database, artifactIds: string[], staleMs: number, limit: number): Promise<string[]> {
  if (!artifactIds.length) return []
  const cutoff = new Date(Date.now() - staleMs).toISOString()
  const rows = await all<{ artifact_id: string }>(
    db,
    `SELECT artifact_id FROM url_artifacts
      WHERE artifact_id IN (${artifactIds.map(() => '?').join(',')}) AND deleted_at IS NULL
        AND scheme IN ('http', 'https') AND (health_checked_at IS NULL OR health_checked_at < ?)
      ORDER BY health_checked_at ASC LIMIT ?`,
    [...artifactIds, cutoff, limit]
  )
  return rows.map((r) => r.artifact_id)
}

// ---------------------------------------------------------------
// Attachments and related artifacts
// ---------------------------------------------------------------

export type RelationKind = 'ATTACHMENT' | 'RELATED'

export interface RelatedEntry {
  linkId: string
  artifactId: string
  title: string
  extension: string | null
  kind: RelationKind
  /** OUT: this artifact points at the other one (its attachment). IN: the other one points here. */
  direction: 'OUT' | 'IN'
  linkedAt: string
  canonicalUrl: string
}

/**
 * Files attached to an artifact and artifacts related to it, in both
 * directions, each filtered by what this person may open. Stored in
 * artifact_links next to lineage (kind ATTACHMENT / RELATED).
 */
export async function relatedFor(
  db: D1Database,
  principal: Principal,
  artifactId: string,
  origin: string
): Promise<{ attachments: RelatedEntry[]; related: RelatedEntry[]; attachedTo: RelatedEntry[] }> {
  type Row = ArtifactRow & { link_id: string; link_kind: RelationKind; linked_at: string; direction: 'OUT' | 'IN' }
  const rows = await all<Row>(
    db,
    `SELECT a.*, l.id AS link_id, l.kind AS link_kind, l.created_at AS linked_at, 'OUT' AS direction
       FROM artifact_links l JOIN artifacts a ON a.id = l.to_artifact_id
      WHERE l.from_artifact_id = ? AND l.kind IN ('ATTACHMENT', 'RELATED') AND a.deleted_at IS NULL
     UNION ALL
     SELECT a.*, l.id AS link_id, l.kind AS link_kind, l.created_at AS linked_at, 'IN' AS direction
       FROM artifact_links l JOIN artifacts a ON a.id = l.from_artifact_id
      WHERE l.to_artifact_id = ? AND l.kind IN ('ATTACHMENT', 'RELATED') AND a.deleted_at IS NULL
      ORDER BY linked_at ASC LIMIT 200`,
    [artifactId, artifactId]
  )
  const entries = rows
    .filter((a) => mayReadArtifact(principal, a))
    .map((a) => ({
      linkId: a.link_id,
      artifactId: a.id,
      title: a.title,
      extension: a.extension,
      kind: a.link_kind,
      direction: a.direction,
      linkedAt: a.linked_at,
      canonicalUrl: `${origin}/a/${a.id}`
    }))
  return {
    attachments: entries.filter((e) => e.kind === 'ATTACHMENT' && e.direction === 'OUT'),
    attachedTo: entries.filter((e) => e.kind === 'ATTACHMENT' && e.direction === 'IN'),
    related: entries.filter((e) => e.kind === 'RELATED')
  }
}

/** Attach `target` to `artifact`, or relate the two. Needs write on `artifact` and read on `target`. */
export async function addRelation(
  db: D1Database,
  principal: Principal,
  artifact: ArtifactRow,
  target: ArtifactRow,
  kind: RelationKind
): Promise<{ linkId: string; created: boolean }> {
  if (!mayWriteArtifact(principal, artifact)) throw forbidden('You cannot change this artifact')
  if (!mayReadArtifact(principal, target)) throw notFound('Artifact not found')
  if (artifact.id === target.id) throw badRequest('An artifact cannot be related to itself')
  // A relation is one link whichever way it was made.
  const existing = await first<{ id: string }>(
    db,
    kind === 'RELATED'
      ? `SELECT id FROM artifact_links WHERE kind = 'RELATED'
           AND ((from_artifact_id = ? AND to_artifact_id = ?) OR (from_artifact_id = ? AND to_artifact_id = ?))`
      : `SELECT id FROM artifact_links WHERE kind = 'ATTACHMENT' AND from_artifact_id = ? AND to_artifact_id = ?`,
    kind === 'RELATED' ? [artifact.id, target.id, target.id, artifact.id] : [artifact.id, target.id]
  )
  if (existing) return { linkId: existing.id, created: false }
  const linkId = prefixed('lnk', ulid())
  await run(
    db,
    `INSERT INTO artifact_links
       (id, from_artifact_id, to_artifact_id, from_version_id, kind, origin, source_provider, source_client, created_by, created_at)
     VALUES (?, ?, ?, NULL, ?, 'USER', ?, ?, ?, ?)`,
    [
      linkId,
      artifact.id,
      target.id,
      kind,
      principal.kind === 'AI_GRANT' ? (principal.provider ?? 'API') : 'WEB',
      principal.clientName ?? null,
      principal.userId,
      nowIso()
    ]
  )
  await recordAudit(db, {
    organizationId: artifact.organization_id,
    workspaceId: artifact.workspace_id,
    actorUserId: principal.userId,
    actorType: principal.kind === 'AI_GRANT' ? 'AI' : 'USER',
    action: 'LINEAGE_ADD',
    targetType: 'artifact',
    targetId: artifact.id,
    metadata: { kind, to: target.id }
  })
  return { linkId, created: true }
}
