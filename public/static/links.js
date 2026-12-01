/**
 * Links (URL artifacts): what a link looks like in lists and on its page.
 *
 * Sheets that save or edit a link live in app.js beside the other save
 * sheets; this module only renders and wires the link-specific blocks.
 */

import { esc, icon, timeAgo, fileBadge, toast } from './ui.js'

/** Schemes the app never puts in an href, whatever the server says. */
const UNSAFE_SCHEME = /^\s*(javascript|vbscript|data|blob|about|view-source|filesystem):/i

/** The href for a stored link, or null when it must not be clickable. */
export function linkHref(url) {
  if (!url || UNSAFE_SCHEME.test(url)) return null
  // A Windows share path opens as file://server/share.
  if (/^\\\\/.test(url)) return `file:${url.replace(/\\/g, '/')}`
  return url
}

export const HEALTH = {
  HEALTHY: { label: 'Healthy', color: 'var(--success, #067647)', bg: 'var(--success-weak, #ecfdf3)' },
  REDIRECTED: { label: 'Redirected', color: 'var(--warning)', bg: 'var(--warning-weak)' },
  BROKEN: { label: 'Broken', color: 'var(--danger)', bg: 'var(--danger-weak)' },
  UNKNOWN: { label: 'Not checked', color: 'var(--text-2)', bg: 'var(--surface-2)' }
}

export function healthChip(link, { small = false } = {}) {
  const status = link?.health?.status || 'UNKNOWN'
  // Checked but not verifiable (sign-in wall, app link) reads differently from never checked.
  const h = status === 'UNKNOWN' && link?.health?.httpStatus ? { ...HEALTH.UNKNOWN, label: 'Unknown' } : HEALTH[status] || HEALTH.UNKNOWN
  return `<span class="chip link-health" data-health="${esc(status)}"
    style="background:${h.bg};color:${h.color};${small ? 'font-size:11px' : ''}">
    <span aria-hidden="true" style="width:7px;height:7px;border-radius:50%;background:currentColor;display:inline-block"></span>
    ${esc(h.label)}</span>`
}

/** The thumbnail for a link: its favicon, or a link badge. */
export function linkThumb(artifact, size = 46) {
  const link = artifact.link
  if (link?.faviconUrl) {
    return `<div class="link-thumb" style="width:${size}px;height:${size}px;flex:none;border-radius:11px;background:var(--surface-2);
      display:flex;align-items:center;justify-content:center">
      <img src="${esc(link.faviconUrl)}" alt="" width="${Math.round(size * 0.5)}" height="${Math.round(size * 0.5)}"
        style="display:block;border-radius:4px" loading="lazy">
    </div>`
  }
  return `<div class="link-thumb" style="width:${size}px;height:${size}px;flex:none;border-radius:11px;background:#e8f1ff;color:#1d4ed8;
    display:flex;align-items:center;justify-content:center">${icon('link', Math.round(size * 0.46))}</div>`
}

/** host · site, for list rows. */
export function linkSubtitle(artifact) {
  const link = artifact.link || {}
  if (link.scheme === 'unc') return 'File share'
  if (link.scheme && !/^https?$/.test(link.scheme)) return `${link.scheme}:// link`
  return link.host || 'Link'
}

function fetchLine(link) {
  const f = link.fetch || {}
  if (f.status === 'PENDING') {
    return `<span id="link-fetching" style="display:inline-flex;gap:6px;align-items:center">
      <span class="spinner spinner-dark" aria-hidden="true" style="width:12px;height:12px"></span> Reading the page…</span>`
  }
  if (f.status === 'OK') return `Title and description read from the page ${esc(timeAgo(f.fetchedAt))}`
  if (f.status === 'SKIPPED') return esc(f.detail || 'This kind of link has no page to read')
  return `Could not read the page${f.detail ? `: ${esc(f.detail)}` : ''}${f.fetchedAt ? ` · last read ${esc(timeAgo(f.fetchedAt))}` : ''}`
}

/**
 * The top of a link's page: preview image, where it goes, Open, health and
 * metadata refresh.
 */
export function linkHero(a) {
  const link = a.link || {}
  const href = linkHref(link.url)
  const health = link.health || {}
  const web = /^https?$/.test(link.scheme || '')
  return `
    <section class="card link-hero" style="padding:0;overflow:hidden;margin-bottom:14px" aria-label="Link">
      ${
        link.imageUrl
          ? `<img src="${esc(link.imageUrl)}" alt="" loading="lazy"
               style="display:block;width:100%;max-height:260px;object-fit:cover;background:var(--surface-2)">`
          : ''
      }
      <div style="padding:16px">
        <div style="display:flex;gap:12px;align-items:center">
          ${linkThumb(a, 40)}
          <div style="flex:1;min-width:0">
            <div style="font-size:12.5px;color:var(--text-2)">${esc(link.siteName || linkSubtitle(a))}</div>
            <div class="link-url" style="font-size:13.5px;font-weight:560;word-break:break-all;line-height:1.4;margin-top:2px">${esc(link.url)}</div>
          </div>
        </div>
        ${
          href
            ? `<a class="btn btn-primary btn-block" id="link-open" href="${esc(href)}" target="_blank" rel="noopener noreferrer"
                 style="margin-top:14px;text-decoration:none;color:#fff">${icon('globe', 17)} Open link</a>`
            : ''
        }
        <button class="btn btn-ghost" id="link-copy" style="margin-top:8px;width:100%;min-height:36px;font-size:13px">
          ${icon('link', 15)} Copy address
        </button>

        <div class="link-status" style="margin-top:14px;padding-top:12px;border-top:1px solid var(--border);display:grid;gap:10px">
          <div style="display:flex;gap:10px;align-items:flex-start">
            <div style="flex:1;min-width:0">
              <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
                <span style="font-size:12.5px;font-weight:600">Link health</span> ${healthChip(link)}
              </div>
              <div style="font-size:12px;color:var(--text-2);margin-top:4px;line-height:1.5;word-break:break-word">
                ${esc(health.detail || (web ? 'Not checked yet' : 'Not checked'))}
                ${health.checkedAt ? ` · checked ${esc(timeAgo(health.checkedAt))}` : ''}
              </div>
            </div>
            ${
              web
                ? `<button class="btn btn-secondary" id="link-check" style="min-height:32px;padding:0 10px;font-size:12.5px;flex:none">
                     ${icon('refresh', 14)} Check now</button>`
                : ''
            }
          </div>
          <div style="display:flex;gap:10px;align-items:flex-start">
            <div style="flex:1;min-width:0;font-size:12px;color:var(--text-2);line-height:1.5">${fetchLine(link)}</div>
            ${
              web && a.canWrite
                ? `<button class="btn btn-secondary" id="link-refresh" style="min-height:32px;padding:0 10px;font-size:12.5px;flex:none">
                     ${icon('refresh', 14)} Refresh details</button>`
                : ''
            }
          </div>
        </div>
      </div>
    </section>`
}

/** Notes: the person's own words about the link, edited in place. */
export function linkNotesCard(a) {
  const link = a.link || {}
  const canEdit = Boolean(a.canWrite)
  if (!canEdit && !link.notes) return ''
  return `
    <section class="card" style="padding:16px;margin-top:12px" aria-label="Notes">
      <h2 style="font-size:13.5px;font-weight:640;margin:0 0 8px">Notes</h2>
      ${
        canEdit
          ? `<textarea id="link-notes" class="input" rows="4" maxlength="20000"
               placeholder="Why this link matters, what to look at…" style="min-height:96px">${esc(link.notes || '')}</textarea>
             <div style="display:flex;justify-content:flex-end;margin-top:8px">
               <button class="btn btn-secondary" id="link-notes-save" style="min-height:34px;padding:0 12px;font-size:13px" disabled>Save notes</button>
             </div>`
          : `<p style="font-size:13.5px;color:var(--text-2);margin:0;white-space:pre-wrap;line-height:1.55">${esc(link.notes)}</p>`
      }
    </section>`
}

function relatedRows(entries, a, canEdit, removeLabel) {
  return entries
    .map(
      (e) => `
      <div class="row" style="padding:10px 14px">
        ${fileBadge(e.extension)}
        <button data-artifact="${esc(e.artifactId)}" style="flex:1;min-width:0;text-align:left;background:none;border:0;padding:0;cursor:pointer;color:inherit">
          <span style="font-weight:600;display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(e.title)}</span>
          <span style="display:block;font-size:11.5px;color:var(--text-2)">Added ${esc(timeAgo(e.linkedAt))}</span>
        </button>
        ${
          canEdit
            ? `<button class="btn btn-ghost" data-unrelate="${esc(e.linkId)}" aria-label="${esc(removeLabel)} ${esc(e.title)}"
                 title="${esc(removeLabel)}" style="min-width:40px;padding:0 8px">${icon('x', 16)}</button>`
            : ''
        }
      </div>`
    )
    .join('')
}

/**
 * Files attached to this artifact, artifacts related to it, and what it is
 * attached to. Links get Attach and Link buttons; other artifacts show the
 * card only when they have entries.
 */
export function relatedCard(a) {
  const related = a.related || { attachments: [], related: [], attachedTo: [] }
  const isLink = a.extension === 'url'
  const canEdit = Boolean(a.canWrite)
  const empty = !related.attachments.length && !related.related.length && !related.attachedTo.length
  if (empty && !(isLink && canEdit)) return ''
  const heading = (text) => `<h2 style="font-size:13.5px;font-weight:640;margin:0;padding:13px 14px 4px">${text}</h2>`
  return `
    <section class="card" style="padding:0;overflow:hidden;margin-top:12px" aria-label="Attachments and related">
      ${isLink || related.attachments.length ? heading('Attachments') : ''}
      ${
        related.attachments.length
          ? relatedRows(related.attachments, a, canEdit, 'Remove attachment')
          : isLink
            ? `<p style="font-size:12.5px;color:var(--text-2);margin:0;padding:2px 14px 8px">No files attached yet.</p>`
            : ''
      }
      ${isLink || related.related.length ? heading('Related artifacts') : ''}
      ${
        related.related.length
          ? relatedRows(related.related, a, canEdit, 'Remove relation')
          : isLink
            ? `<p style="font-size:12.5px;color:var(--text-2);margin:0;padding:2px 14px 8px">Nothing linked yet.</p>`
            : ''
      }
      ${related.attachedTo.length ? heading('Attached to') + relatedRows(related.attachedTo, a, false, '') : ''}
      ${
        isLink && canEdit
          ? `<div style="display:flex;gap:8px;padding:8px 14px 14px">
               <button class="btn btn-secondary" id="related-attach" style="flex:1;min-height:36px;font-size:13px">${icon('upload', 15)} Attach a file</button>
               <button class="btn btn-secondary" id="related-link" style="flex:1;min-height:36px;font-size:13px">${icon('link', 15)} Link an artifact</button>
               <input type="file" id="related-file" hidden>
             </div>`
          : ''
      }
    </section>`
}

/** Wires the link blocks on the detail screen. */
export function wireLinkDetail(root, ctx, a) {
  const api = ctx.api
  const reloadSoon = () => ctx.reload()

  root.querySelector('#link-copy')?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(a.link?.url || '')
      toast('Address copied', 'success')
    } catch {
      toast('Could not copy', 'error')
    }
  })

  const busy = (button, label) => {
    if (!button) return () => {}
    const html = button.innerHTML
    button.disabled = true
    button.textContent = label
    return () => {
      button.disabled = false
      button.innerHTML = html
    }
  }

  root.querySelector('#link-check')?.addEventListener('click', async (event) => {
    const done = busy(event.currentTarget, 'Checking…')
    try {
      const result = await api.checkLink(a.id)
      const status = result?.artifact?.link?.health?.status
      toast(`Link health: ${(HEALTH[status] || HEALTH.UNKNOWN).label}`, status === 'BROKEN' ? 'error' : 'success')
      reloadSoon()
    } catch (error) {
      toast(error.message || 'Check failed', 'error')
      done()
    }
  })

  root.querySelector('#link-refresh')?.addEventListener('click', async (event) => {
    const done = busy(event.currentTarget, 'Reading…')
    try {
      await api.refreshLink(a.id)
      toast('Details refreshed', 'success')
      reloadSoon()
    } catch (error) {
      toast(error.message || 'Refresh failed', 'error')
      done()
    }
  })

  const notes = root.querySelector('#link-notes')
  const saveNotes = root.querySelector('#link-notes-save')
  notes?.addEventListener('input', () => {
    if (saveNotes) saveNotes.disabled = notes.value === (a.link?.notes || '')
  })
  saveNotes?.addEventListener('click', async () => {
    saveNotes.disabled = true
    try {
      await api.updateLink(a.id, { notes: notes.value })
      a.link.notes = notes.value
      toast('Notes saved', 'success')
    } catch (error) {
      toast(error.message || 'Could not save notes', 'error')
      saveNotes.disabled = false
    }
  })

  root.querySelectorAll('[data-unrelate]').forEach((button) => {
    button.addEventListener('click', async (event) => {
      event.stopPropagation()
      try {
        await api.removeLink(a.id, button.dataset.unrelate)
        toast('Removed', 'success')
        reloadSoon()
      } catch (error) {
        toast(error.message || 'Could not remove it', 'error')
      }
    })
  })

  const fileInput = root.querySelector('#related-file')
  root.querySelector('#related-attach')?.addEventListener('click', () => fileInput?.click())
  fileInput?.addEventListener('change', async () => {
    const file = fileInput.files?.[0]
    if (!file) return
    toast(`Uploading ${file.name}…`)
    try {
      const form = new FormData()
      form.append('file', file)
      form.append('workspaceId', a.workspaceId)
      const uploaded = await api.uploadArtifact(form)
      const fileId = uploaded?.artifact?.id
      if (!fileId) throw new Error('The file could not be uploaded')
      await api.relateArtifact(a.id, fileId, 'ATTACHMENT')
      toast(`Attached ${file.name}`, 'success')
      reloadSoon()
    } catch (error) {
      toast(error.message || 'Could not attach the file', 'error')
    }
  })
  root.querySelector('#related-link')?.addEventListener('click', () => ctx.openRelateSheet(a))

  // While the page is being read, look again shortly so the title and icon appear.
  if (a.link?.fetch?.status === 'PENDING' && root.querySelector('#link-fetching')) {
    const started = Date.now()
    const poll = async () => {
      if (!document.body.contains(root.querySelector('#link-fetching'))) return
      try {
        const fresh = await api.getArtifact(a.id)
        if (fresh?.artifact?.link?.fetch?.status !== 'PENDING') return reloadSoon()
      } catch {
        return
      }
      if (Date.now() - started < 20000) setTimeout(poll, 1500)
    }
    setTimeout(poll, 1200)
  }
}
