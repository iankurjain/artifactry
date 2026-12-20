/**
 * Native app association files (mobile/ Capacitor apps).
 *
 *   GET /.well-known/apple-app-site-association  → iOS Universal Links
 *   GET /.well-known/assetlinks.json             → Android App Links
 *
 * They tell iOS and Android that links on the app origin may open in the
 * Artifactry app instead of the browser. Both are off until configured:
 *
 *   IOS_APP_IDS              comma-separated "<TEAM_ID>.<bundle id>", e.g.
 *                            "ABCDE12345.app.artifactry.mobile"
 *   ANDROID_APP_PACKAGE      the Android applicationId (app.artifactry.mobile)
 *   ANDROID_CERT_SHA256      comma-separated SHA-256 signing-certificate
 *                            fingerprints ("AB:CD:…"), from Play Console's
 *                            App signing page and/or the upload keystore
 *
 * None of these is a secret: the files are public by design. Unset, each route
 * answers 404, which is what iOS and Android expect from a site that has not
 * opted in. The path list matches the intent filter in
 * mobile/android/app/src/main/AndroidManifest.xml.
 */

import { Hono } from 'hono'
import type { AppEnv } from '../middleware'

const mobileApp = new Hono<AppEnv>()

/** Paths that open in the app: artifacts, shares, handoffs, invitations, workspaces. */
export const APP_LINK_PATHS = ['/a/*', '/s/*', '/h/*', '/join/*', '/workspace/*']

function list(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean)
}

function notConfigured(): Response {
  return new Response('Not Found', {
    status: 404,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }
  })
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'public, max-age=3600'
    }
  })
}

mobileApp.get('/.well-known/apple-app-site-association', (c) => {
  const appIDs = list(c.env.IOS_APP_IDS)
  if (!appIDs.length) return notConfigured()
  return json({
    applinks: {
      details: [
        {
          appIDs,
          components: APP_LINK_PATHS.map((path) => ({ '/': path }))
        }
      ]
    },
    webcredentials: { apps: appIDs }
  })
})

mobileApp.get('/.well-known/assetlinks.json', (c) => {
  const env = c.env
  const fingerprints = list(env.ANDROID_CERT_SHA256)
  const packageName = (env.ANDROID_APP_PACKAGE ?? '').trim()
  if (!fingerprints.length || !packageName) return notConfigured()
  return json([
    {
      relation: ['delegate_permission/common.handle_all_urls'],
      target: {
        namespace: 'android_app',
        package_name: packageName,
        sha256_cert_fingerprints: fingerprints
      }
    }
  ])
})

export default mobileApp
