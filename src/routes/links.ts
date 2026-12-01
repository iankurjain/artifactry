/**
 * Link (URL artifact) routes. See lib/links.ts for the model.
 *
 *   POST   /api/v1/links/preview                    read a page before saving (title, description, duplicate)
 *   POST   /api/v1/links                            save a link
 *   PATCH  /api/v1/artifacts/:artifactId/link       change the address, title, description or notes
 *   POST   /api/v1/artifacts/:artifactId/link/refresh   re-read the page (metadata and health)
 *   POST   /api/v1/artifacts/:artifactId/link/check     check health only
 *   GET    /api/v1/artifacts/:artifactId/link/favicon   the stored favicon
 *   GET    /api/v1/artifacts/:artifactId/link/image     the stored Open Graph image
 *   POST   /api/v1/artifacts/:artifactId/related    attach a file or relate another artifact
 *
 * Removing an attachment or a relation uses DELETE /api/v1/artifacts/:id/links/:linkId,
 * the same call that removes a lineage link.
 */

import { Hono, type Context } from 'hono'
import type { AppEnv } from '../middleware'
import type { ArtifactRow, Principal } from '../types'
import { guarded, rateLimit, requirePrincipal } from '../middleware'
import { artifactAccess, loadArtifactFor } from '../lib/access'
import { assertWorkspaceAccess } from '../lib/principal'
import { badRequest, notFound, ok, readJson } from '../lib/http'
import { decideTags, tagsByState } from '../lib/tags'
import { collectionsOf, fileIntoCollections } from '../lib/collections'
import { loadArtifact } from '../lib/artifacts'
import {
  LinkInputError,
  addRelation,
  createLink,
  enrichNewLink,
  findDuplicate,
  inspectLink,
  loadLink,
  parseLinkInput,
  presentLink,
  refreshLink,
  updateLink,
  type LinkMetadata,
  type ParsedLink,
  type RelationKind
} from '../lib/links'
import { presentArtifact, resolveUploadWorkspace } from './artifacts'

const links = new Hono<AppEnv>()

/** Runs work after the response, where the runtime allows it; never fails the request. */
export function inBackground(c: Context<AppEnv>, work: () => Promise<unknown>): void {
  const task = work().catch((err) => console.error('[links] background task failed', err))
  try {
    c.executionCtx.waitUntil(task)
  } catch {
    // No execution context (tests, some local runners): the task still runs.
  }
}

function parseOrThrow(raw: unknown): ParsedLink {
  try {
    return parseLinkInput(raw)
  } catch (err) {
    if (err instanceof LinkInputError) throw badRequest(err.message)
    throw err
  }
}

async function linkResponse(c: Context<AppEnv>, artifactId: string) {
  const artifact = await loadArtifact(c.env.DB, artifactId)
  const row = await loadLink(c.env.DB, artifactId)
  if (!artifact || !row) throw notFound('Link not found')
  const collections = (await collectionsOf(c.env.DB, [artifactId])).get(artifactId) ?? []
  const tagState = await tagsByState(c.env.DB, artifactId)
  return presentArtifact(artifact as unknown as Record<string, unknown>, {
    tags: tagState.confirmed,
    tagsByState: tagState,
    collections,
    link: presentLink(row),
    canonicalUrl: `${new URL(c.req.url).origin}/a/${artifactId}`
  })
}

async function loadLinkArtifact(c: Context<AppEnv>, principal: Principal): Promise<ArtifactRow> {
  const access = await artifactAccess(c.env.DB, principal, c.req.param('artifactId')!)
  if (access.artifact.extension !== 'url') throw notFound('This artifact is not a link')
  return access.artifact
}

// ---------------------------------------------------------------
// Preview and create
// ---------------------------------------------------------------

links.post(
  '/links/preview',
  rateLimit({ bucket: 'link:preview', limit: 120, windowSeconds: 300 }),
  guarded(async (c) => {
    const principal = requirePrincipal(c)
    const body = await readJson<{ url?: unknown; workspaceId?: string }>(c)
    const link = parseOrThrow(body.url)
    const workspace = await resolveUploadWorkspace(c, principal, body.workspaceId)
    const duplicate = await findDuplicate(c.env.DB, principal, workspace.id, link.normalized)
    const inspection = duplicate ? null : await inspectLink(link, true)
    return ok(c, {
      link: { url: link.url, normalizedUrl: link.normalized, scheme: link.scheme, host: link.host, fetchable: link.fetchable },
      metadata: inspection?.metadata
        ? { title: inspection.metadata.title, description: inspection.metadata.description, siteName: inspection.metadata.siteName }
        : null,
      metadataDetail: inspection?.metadataDetail ?? null,
      health: inspection?.health ?? null,
      duplicate: duplicate
        ? {
            ...(duplicate.readable ? duplicate : { id: null, title: null, url: null, readable: false }),
            collections: duplicate.readable ? ((await collectionsOf(c.env.DB, [duplicate.id])).get(duplicate.id) ?? []) : []
          }
        : null
    })
  })
)

links.post(
  '/links',
  rateLimit({ bucket: 'artifact:create', limit: 60, windowSeconds: 300 }),
  guarded(async (c) => {
    const principal = requirePrincipal(c)
    const body = await readJson<{
      url?: unknown
      workspaceId?: string
      title?: string
      description?: string
      notes?: string
      tags?: unknown
      collectionIds?: unknown
      metadata?: { title?: unknown; description?: unknown; siteName?: unknown }
    }>(c)
    const link = parseOrThrow(body.url)
    const workspace = await resolveUploadWorkspace(c, principal, body.workspaceId)

    // What a preview already read, so the page title shows at once. Only text is
    // taken from the client; images are always fetched by the server.
    const text = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null)
    const prefetched: LinkMetadata | null = body.metadata
      ? {
          title: text(body.metadata.title, 300),
          description: text(body.metadata.description, 1000),
          siteName: text(body.metadata.siteName, 120),
          faviconUrl: null,
          imageUrl: null
        }
      : null

    let artifactId: string
    try {
      artifactId = await createLink(c.env, principal, {
        link,
        workspace,
        title: typeof body.title === 'string' ? body.title : null,
        description: typeof body.description === 'string' ? body.description : null,
        notes: typeof body.notes === 'string' ? body.notes : null,
        prefetched
      })
    } catch (err) {
      // Tell the person which collections the existing link is in, so the app
      // can offer to add it to the one they are working in instead.
      const existing = (err as { existing?: { id: string; readable: boolean } }).existing
      if (existing?.readable) {
        const details = (err as { details?: Record<string, unknown> }).details ?? {}
        ;(err as { details?: unknown }).details = {
          ...details,
          existing: { ...(details.existing as object), collections: (await collectionsOf(c.env.DB, [existing.id])).get(existing.id) ?? [] }
        }
      }
      throw err
    }

    let tagWarning: string | null = null
    const tagSlugs = Array.isArray(body.tags) ? body.tags.map(String).filter(Boolean) : []
    if (tagSlugs.length) {
      try {
        const artifact = await loadArtifact(c.env.DB, artifactId)
        await decideTags(
          c.env.DB,
          principal,
          { id: artifactId, organization_id: workspace.organization_id, current_version_id: artifact?.current_version_id ?? null },
          { add: tagSlugs }
        )
      } catch (err) {
        tagWarning = err instanceof Error ? err.message : 'Tags could not be applied'
      }
    }
    const collectionIds = Array.isArray(body.collectionIds) ? body.collectionIds.map(String) : []
    await fileIntoCollections(c.env.DB, principal, { id: artifactId, workspace_id: workspace.id, extension: 'url' }, collectionIds)

    if (link.fetchable) inBackground(c, () => enrichNewLink(c.env, principal, artifactId))

    return ok(
      c,
      {
        artifact: await linkResponse(c, artifactId),
        canonicalUrl: `${new URL(c.req.url).origin}/a/${artifactId}`,
        workspace: { id: workspace.id, name: workspace.name },
        ...(tagWarning ? { tagWarning } : {})
      },
      201
    )
  })
)

// ---------------------------------------------------------------
// Edit, refresh, check
// ---------------------------------------------------------------

links.patch(
  '/artifacts/:artifactId/link',
  guarded(async (c) => {
    const principal = requirePrincipal(c)
    const artifact = await loadLinkArtifact(c, principal)
    const body = await readJson<{ url?: unknown; title?: unknown; description?: unknown; notes?: unknown }>(c)
    const { urlChanged } = await updateLink(c.env, principal, artifact, body)
    if (urlChanged) {
      const row = await loadLink(c.env.DB, artifact.id)
      if (row?.fetch_status === 'PENDING') inBackground(c, () => enrichNewLink(c.env, principal, artifact.id))
    }
    return ok(c, { artifact: await linkResponse(c, artifact.id), urlChanged })
  })
)

links.post(
  '/artifacts/:artifactId/link/refresh',
  rateLimit({ bucket: 'link:refresh', limit: 60, windowSeconds: 300 }),
  guarded(async (c) => {
    const principal = requirePrincipal(c)
    const artifact = await loadLinkArtifact(c, principal)
    // Anyone who can open a link may refresh what it shows: it only re-reads public data.
    await refreshLink(c.env, artifact.id, { metadata: true })
    return ok(c, { artifact: await linkResponse(c, artifact.id) })
  })
)

links.post(
  '/artifacts/:artifactId/link/check',
  rateLimit({ bucket: 'link:refresh', limit: 60, windowSeconds: 300 }),
  guarded(async (c) => {
    const principal = requirePrincipal(c)
    const artifact = await loadLinkArtifact(c, principal)
    await refreshLink(c.env, artifact.id, { metadata: false })
    return ok(c, { artifact: await linkResponse(c, artifact.id) })
  })
)

links.get(
  '/artifacts/:artifactId/link/:image{favicon|image}',
  guarded(async (c) => {
    const principal = requirePrincipal(c)
    const artifact = await loadLinkArtifact(c, principal)
    const row = await loadLink(c.env.DB, artifact.id)
    const isFavicon = c.req.param('image') === 'favicon'
    const key = isFavicon ? row?.favicon_key : row?.og_image_key
    const type = isFavicon ? row?.favicon_type : row?.og_image_type
    if (!key || !type) throw notFound('No image stored for this link')
    const object = await c.env.R2.get(key)
    if (!object) throw notFound('No image stored for this link')
    return new Response(object.body, {
      headers: {
        'Content-Type': type,
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Content-Disposition': 'inline',
        'Cache-Control': 'private, max-age=86400'
      }
    })
  })
)

// ---------------------------------------------------------------
// Attachments and related artifacts
// ---------------------------------------------------------------

links.post(
  '/artifacts/:artifactId/related',
  guarded(async (c) => {
    const principal = requirePrincipal(c)
    const access = await artifactAccess(c.env.DB, principal, c.req.param('artifactId')!)
    const body = await readJson<{ artifactId?: unknown; kind?: unknown }>(c)
    const kind: RelationKind = body.kind === 'ATTACHMENT' ? 'ATTACHMENT' : body.kind === 'RELATED' ? 'RELATED' : (null as never)
    if (!kind) throw badRequest('kind must be ATTACHMENT or RELATED')
    if (typeof body.artifactId !== 'string' || !body.artifactId) throw badRequest('Provide artifactId')
    const target = await loadArtifactFor(c.env.DB, body.artifactId)
    if (!target) throw notFound('Artifact not found')
    const result = await addRelation(c.env.DB, principal, access.artifact, target, kind)
    return ok(c, result, result.created ? 201 : 200)
  })
)

/** Duplicate check without reading the page (used while typing). */
links.get(
  '/links/duplicate',
  guarded(async (c) => {
    const principal = requirePrincipal(c)
    const link = parseOrThrow(c.req.query('url'))
    const workspaceId = c.req.query('workspaceId')
    if (!workspaceId) throw badRequest('Provide workspaceId')
    await assertWorkspaceAccess(c.env.DB, principal, workspaceId, 'artifact.read')
    const duplicate = await findDuplicate(c.env.DB, principal, workspaceId, link.normalized)
    return ok(c, {
      normalizedUrl: link.normalized,
      duplicate: duplicate?.readable
        ? { ...duplicate, collections: (await collectionsOf(c.env.DB, [duplicate.id])).get(duplicate.id) ?? [] }
        : duplicate
          ? { id: null, title: null, url: null, readable: false, collections: [] }
          : null
    })
  })
)

export default links
