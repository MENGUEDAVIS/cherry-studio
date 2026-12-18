import { generateKeyPairSync } from 'node:crypto'
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { FlattenedSign } from 'jose'
import { create } from 'tar'
import { vi } from 'vitest'

import { packOfficialArchive } from '../package/official/archive'
import type { Catalog, Release } from '../package/official/contracts'
import { npmIntegrity } from '../package/official/npm'
import { OfficialPluginClient } from '../package/official/OfficialPluginClient'
import { assetUrl, capabilityDigest, catalogUrl, catalogHeader, npmPackage } from '../package/official/trust'

export function npmFixture(metadata: unknown, bytes: Uint8Array, extra: string[] = []) {
  const cwd = mkdtempSync(join(tmpdir(), 'official-npm-'))
  try {
    writeFileSync(join(cwd, 'package.json'), JSON.stringify(metadata))
    writeFileSync(join(cwd, 'package.cherry'), bytes)
    writeFileSync(join(cwd, 'index.js'), 'throw new Error()')
    const file = join(cwd, 'package.tgz')
    create({ cwd, file, sync: true, gzip: true, prefix: 'package', portable: true }, [
      'package.json',
      'package.cherry',
      ...extra
    ])
    return readFileSync(file)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

export async function officialFixture(entries?: { server?: string; ui?: string }, extraId?: string) {
  const catalog = generateKeyPairSync('ed25519')
  const host = {
    platform: 'linux-x64',
    channel: 'stable',
    sdk: '1.0.0',
    cherry: '2.3.0'
  } as const
  const assets = new Map<string, Buffer>()
  const releases: Release[] = []
  const manifest = JSON.parse(readFileSync('plugins/github/plugin.json', 'utf8'))
  if (entries && !entries.server) delete manifest.extensions['com.cherryai.studio'].native.server
  if (entries && !entries.ui) delete manifest.extensions['com.cherryai.studio'].native.ui
  const targets = ['1.0.0', '1.1.0', '1.2.0'].map((version) => ({ name: manifest.name as string, version }))
  if (extraId) targets.push({ name: extraId, version: '1.0.0' })
  for (const { name, version } of targets) {
    const archive = packOfficialArchive(
      new Map([
        ['plugin.json', Buffer.from(JSON.stringify({ ...manifest, name, version }))],
        ...Object.keys(manifest.extensions['com.cherryai.studio'].native).map(
          (side) =>
            [
              `com.cherryai.studio/${side}/index.mjs`,
              Buffer.from(entries?.[side as keyof typeof entries] ?? 'throw new Error("unexpected execution")')
            ] as const
        )
      ])
    )
    const sourceSha = 'b'.repeat(40)
    const url = assetUrl(archive.manifest)
    const tarball = npmFixture({ name: npmPackage(archive.manifest), version }, archive.bytes)
    releases.push({
      integrity: npmIntegrity(tarball),
      tarballLength: tarball.length,
      pluginId: name,
      version,
      sourceSha,
      channel: 'stable',
      platform: 'universal',
      engines: archive.manifest.extension.engines,
      assetUrl: url,
      capabilityDigest: capabilityDigest(archive),
      sha256: archive.sha256,
      length: archive.bytes.length
    })
    assets.set(url, tarball)
  }
  async function publish(sequence: number, change: Partial<Catalog> = {}) {
    const value = {
      sequence,
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      releases,
      revocations: [],
      minimumSafeVersions: Object.fromEntries(targets.map(({ name }) => [name, '1.0.0'])),
      ...change
    }
    const signed = await new FlattenedSign(Buffer.from(JSON.stringify(value)))
      .setProtectedHeader(catalogHeader)
      .sign(catalog.privateKey)
    assets.set(catalogUrl, Buffer.from(JSON.stringify(signed)))
  }
  await publish(1)
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    const raw = assets.get(String(url))
    if (!raw) throw new Error('Unexpected URL')
    return new Response(new Uint8Array(raw), { headers: { etag: '"revision"' } })
  })
  return {
    host,
    client: () => new OfficialPluginClient(host, catalog.publicKey),
    publish,
    releases,
    fetch,
    assets,
    id: manifest.name as string
  }
}
