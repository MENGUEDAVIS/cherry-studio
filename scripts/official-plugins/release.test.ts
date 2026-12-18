import { execFileSync } from 'node:child_process'
import { generateKeyPairSync, type KeyObject } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { FlattenedSign } from 'jose'
import { expect, it, onTestFinished } from 'vitest'

import { packOfficialArchive } from '../../src/main/features/plugins/package/official/archive'
import type { Catalog } from '../../src/main/features/plugins/package/official/contracts'
import {
  assetUrl,
  catalogHeader,
  pinnedCatalogKey,
  verifyCatalog,
  verifyOfficialRelease
} from '../../src/main/features/plugins/package/official/trust'

const other = generateKeyPairSync('ed25519')
const catalog = generateKeyPairSync('ed25519')
const key = catalog.publicKey
const sha = '7'.repeat(40)
function run(publicKey: KeyObject, key: KeyObject | undefined, ...args: string[]) {
  return JSON.parse(
    execFileSync(process.execPath, ['--import', 'tsx', 'scripts/official-plugins/release.ts', ...args], {
      encoding: 'utf8',
      stdio: 'pipe',
      env: {
        ...process.env,
        PLUGIN_CATALOG_PUBLIC_KEY: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
        PLUGIN_SIGNING_KEY: key?.export({ format: 'pem', type: 'pkcs8' }).toString()
      }
    })
  )
}
async function checkpoint(path: string, value: Catalog) {
  const signed = await new FlattenedSign(Buffer.from(JSON.stringify(value)))
    .setProtectedHeader(catalogHeader)
    .sign(catalog.privateKey)
  writeFileSync(path, JSON.stringify(signed))
}

const cli = run.bind(null, catalog.publicKey)

it('requires the protected variable to match the host catalog pin', () => {
  expect(run(pinnedCatalogKey(), undefined, 'verify-pin')).toEqual({ verified: true })
  expect(() => run(catalog.publicKey, undefined, 'verify-pin')).toThrow('Unexpected catalog')
}, 30000)

function fixture(source = 'throw new Error("never import"); export default {}') {
  const dir = mkdtempSync(join(tmpdir(), 'plugin-release-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const archive = packOfficialArchive(
    new Map([
      ['plugin.json', readFileSync('plugins/github/plugin.json')],
      ...['server', 'ui'].map((side) => [`com.cherryai.studio/${side}/index.mjs`, Buffer.from(source)] as const)
    ])
  )
  const path = join(dir, `${archive.manifest.pluginId}-${archive.manifest.version}.cherry`)
  writeFileSync(path, archive.bytes)
  return { archive, path, out: join(dir, 'catalog.json') }
}

it('refuses to pack an independently built module with an unsupported import', () => {
  const { path } = fixture('import main from "@main/application"; export default main')
  expect(() => cli(undefined, 'pack', path, sha)).toThrow('Unexpected external import')
}, 30000)

it('packs an npm tarball and publishes a catalog that the host can renew and revoke', async () => {
  const { archive, path, out } = fixture()
  const { pluginId, version } = archive.manifest
  const metadata = cli(undefined, 'pack', path, sha)
  expect(metadata.name).toBe('@cherrystudio/official-github')
  expect(metadata.integrity).toMatch(/^sha512-/)
  expect(cli(undefined, 'check', path, sha)).toEqual(metadata)
  expect(cli(catalog.privateKey, 'append', '-', out, path, sha).sequence).toBe(1)
  const input = {
    key,
    catalog: readFileSync(out),
    bytes: readFileSync(path),
    request: {
      pluginId,
      version,
      platform: 'darwin-arm64',
      channel: 'stable',
      cherry: '2.3.0',
      sdk: '1.0.0'
    }
  } as const
  expect((await verifyOfficialRelease(input)).sha256).toBe(archive.sha256)
  const renewed = out + '.new'
  const expired = { ...(await verifyCatalog(input.catalog, key)), expiresAt: 1 }
  await checkpoint(out, expired)
  cli(catalog.privateKey, 'renew', out, renewed)
  const previous = readFileSync(renewed)
  const refreshed = await verifyCatalog(previous, key, readFileSync(out))
  expect(refreshed.sequence).toBe(2)
  expect(refreshed.expiresAt).toBeGreaterThan(expired.expiresAt)
  cli(catalog.privateKey, 'revoke', renewed, out + '.revoked', pluginId, archive.sha256)
  await expect(verifyOfficialRelease({ ...input, previous, catalog: readFileSync(out + '.revoked') })).rejects.toThrow(
    'unavailable'
  )
}, 60000)

it('refuses a different source, an untrusted key and version reuse without writing a candidate', () => {
  const { path, out } = fixture()
  cli(undefined, 'pack', path, sha)
  expect(() => cli(catalog.privateKey, 'append', '-', out, path, 'b'.repeat(40))).toThrow('identity')
  expect(() => cli(other.privateKey, 'append', '-', out, path, sha)).toThrow('Wrong catalog signing key')
  expect(existsSync(out)).toBe(false)
  cli(catalog.privateKey, 'append', '-', out, path, sha)
  expect(() => cli(catalog.privateKey, 'append', out, out + '.next', path, sha)).toThrow('Invalid release target')
  expect(existsSync(out + '.next')).toBe(false)
}, 60000)

it('raises the floor only to a published version and keeps it on rollback attempts', async () => {
  const { archive, path, out } = fixture()
  const { pluginId, version } = archive.manifest
  cli(undefined, 'pack', path, sha)
  cli(catalog.privateKey, 'append', '-', out, path, sha)
  const current = await verifyCatalog(readFileSync(out), key)
  const next = '2.0.0'
  current.releases.push({ ...current.releases[0], version: next, assetUrl: assetUrl({ pluginId, version: next }) })
  await checkpoint(out, current)
  const raised = out + '.raised'
  expect(() => cli(catalog.privateKey, 'floor', out, raised, pluginId, '3.0.0')).toThrow('Unknown floor')
  cli(catalog.privateKey, 'floor', out, raised, pluginId, next)
  expect((await verifyCatalog(readFileSync(raised), key, readFileSync(out))).minimumSafeVersions[pluginId]).toBe(next)
  expect(() => cli(catalog.privateKey, 'floor', raised, out + '.lower', pluginId, version)).toThrow('rollback')
  expect(existsSync(out + '.lower')).toBe(false)
}, 60000)

it('rejects an append that would consume emergency revocation space', async () => {
  const { archive, path, out } = fixture()
  const { pluginId } = archive.manifest
  cli(undefined, 'pack', path, sha)
  cli(catalog.privateKey, 'append', '-', out, path, sha)
  const current = await verifyCatalog(readFileSync(out), key)
  const [release] = current.releases
  current.releases = Array.from({ length: 2300 }, (_, i) => {
    const version = '0.1.' + i
    return { ...release, version, assetUrl: assetUrl({ pluginId, version }), sha256: i.toString(16).padStart(64, '0') }
  })
  await checkpoint(out, current)
  expect(() => cli(catalog.privateKey, 'append', out, out + '.full', path, sha)).toThrow('revocation')
  expect(existsSync(out + '.full')).toBe(false)
  cli(catalog.privateKey, 'revoke', out, out + '.revoked', pluginId, current.releases[0].sha256)
}, 60000)
