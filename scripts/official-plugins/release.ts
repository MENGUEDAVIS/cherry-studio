import { execFileSync } from 'node:child_process'
import { createPrivateKey, createPublicKey } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { FlattenedSign } from 'jose'
import semver from 'semver'

import { maxArchiveBytes } from '../../src/main/features/plugins/package/official/archive'
import type { Catalog, Release } from '../../src/main/features/plugins/package/official/contracts'
import { npmIntegrity, readNpmTarball } from '../../src/main/features/plugins/package/official/npm'
import {
  assetUrl,
  capabilityDigest,
  catalogHeader,
  maxCatalogBytes,
  maxTarballBytes,
  readCatalogCheckpoint,
  npmPackage,
  pinnedCatalogKey,
  verifyCatalog
} from '../../src/main/features/plugins/package/official/trust'
import { inspectReleaseArchive, readRegularFile } from './package'
import { releaseTarget } from './target'

function required(name: string) {
  const value = process.env[name]
  if (!value) throw new Error(`Missing ${name}`)
  return value
}

function publicKey() {
  return createPublicKey(required('PLUGIN_CATALOG_PUBLIC_KEY'))
}

async function sign(payload: Buffer) {
  const key = createPrivateKey(required('PLUGIN_SIGNING_KEY'))
  if (key.asymmetricKeyType !== 'ed25519' || !createPublicKey(key).equals(publicKey()))
    throw new Error('Wrong catalog signing key')
  return new FlattenedSign(payload).setProtectedHeader(catalogHeader).sign(key)
}

function readTarball(path: string) {
  const data = readRegularFile(path, maxTarballBytes)
  return { data, integrity: npmIntegrity(data) }
}

function pack(bytes: Buffer, metadata: object) {
  const cwd = mkdtempSync(join(tmpdir(), 'cherry-npm-'))
  try {
    writeFileSync(join(cwd, 'package.json'), JSON.stringify(metadata))
    writeFileSync(join(cwd, 'package.cherry'), bytes)
    const output = execFileSync('npm', ['pack', '--ignore-scripts', '--json'], { cwd, encoding: 'utf8' })
    const [packed] = JSON.parse(output)
    const tarball = readTarball(join(cwd, basename(packed.filename)))
    if (tarball.integrity !== packed.integrity) throw new Error('Unexpected npm pack integrity')
    return tarball
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

function packageRelease(path: string, sourceSha: string, create: boolean): Release {
  if (!/^[0-9a-f]{40}$/.test(sourceSha)) throw new Error('Expected full source commit SHA')
  const bytes = readRegularFile(path, maxArchiveBytes)
  const archive = inspectReleaseArchive(bytes)
  const { manifest, sha256, fileName } = archive
  if (process.env.PLUGIN_ID !== undefined) releaseTarget(required('PLUGIN_ID')).check(archive.inventory)
  if (basename(path) !== fileName) throw new Error('Unexpected release filename')
  const tarball = join(dirname(path), 'package.tgz')
  const target = { pluginId: manifest.pluginId, version: manifest.version, sourceSha }
  const metadata = {
    name: npmPackage(target),
    version: target.version,
    repository: { type: 'git', url: 'git+https://github.com/CherryHQ/cherry-studio.git' },
    cherrySource: sourceSha
  }
  const { data, integrity } = create ? pack(bytes, metadata) : readTarball(tarball)
  const payload = readNpmTarball(data)
  if (!isDeepStrictEqual(payload.metadata, metadata)) throw new Error('Unexpected npm package identity')
  if (!payload.archive.equals(bytes)) throw new Error('npm payload mismatch')
  if (create) writeFileSync(tarball, data, { flag: 'wx' })
  return {
    ...target,
    integrity,
    tarballLength: data.length,
    channel: semver.prerelease(manifest.version) ? 'preview' : 'stable',
    platform: 'universal',
    engines: manifest.extension.engines,
    capabilityDigest: capabilityDigest(archive),
    assetUrl: assetUrl(manifest),
    length: bytes.length,
    sha256
  }
}

async function updateCatalog(action: string, previous: string, out: string, args: string[]) {
  const key = publicKey()
  const checkpoint = previous === '-' ? undefined : readRegularFile(previous, maxCatalogBytes)
  if (!checkpoint && action !== 'append') throw new Error('Expected existing catalog')
  const current: Catalog = checkpoint
    ? await readCatalogCheckpoint(checkpoint, key)
    : {
        sequence: 0,
        expiresAt: 0,
        releases: [],
        minimumSafeVersions: {},
        revocations: []
      }
  const [first, second] = args
  if (action === 'append' && args.length === 2) {
    const release = packageRelease(first, second, false)
    current.releases.push(release)
    current.minimumSafeVersions[release.pluginId] ??= release.version
  } else if (action === 'revoke' && args.length === 2) {
    const target = current.releases.find((r) => r.pluginId === first && r.sha256 === second)
    if (!target || current.revocations.some((r) => r.pluginId === first && r.sha256 === second))
      throw new Error('Expected an unrevoked target')
    current.revocations.push({ pluginId: first, sha256: second })
  } else if (action === 'floor' && args.length === 2) {
    if (!current.releases.some((r) => r.pluginId === first && r.version === second))
      throw new Error('Unknown floor target')
    current.minimumSafeVersions[first] = second
  } else if (action !== 'renew' || args.length !== 0) {
    throw new Error('Expected append <archive> <source-sha>, revoke <id> <digest>, floor <id> <version> or renew')
  }
  current.sequence++
  current.expiresAt = Math.floor(Date.now() / 1000) + 30 * 86400
  const envelope = await sign(Buffer.from(JSON.stringify(current)))
  if (action === 'append' || action === 'floor') {
    // Leave room to revoke every remaining digest, even across sequence digit boundaries.
    const revoked = new Set(current.revocations.map((r) => r.pluginId + ':' + r.sha256))
    const revocations = [...current.revocations]
    for (const { pluginId, sha256 } of current.releases) {
      if (!revoked.has(pluginId + ':' + sha256)) revocations.push({ pluginId, sha256 })
    }
    const worstCase = { ...current, sequence: Number.MAX_SAFE_INTEGER, expiresAt: Number.MAX_SAFE_INTEGER, revocations }
    const payload = Buffer.from(JSON.stringify(worstCase)).toString('base64url')
    if (Buffer.byteLength(JSON.stringify({ ...envelope, payload })) > maxCatalogBytes)
      throw new Error('Insufficient catalog space for emergency revocations')
  }
  const signed = Buffer.from(JSON.stringify(envelope))
  await verifyCatalog(signed, key, checkpoint)
  writeFileSync(out, signed, { flag: 'wx' })
  return { sequence: current.sequence, expiresAt: current.expiresAt }
}

async function run([command, ...args]: string[]) {
  if (command === 'verify-pin' && args.length === 0) {
    if (!publicKey().equals(pinnedCatalogKey())) throw new Error('Unexpected catalog public key')
    return { verified: true }
  }
  const [first, second, ...rest] = args
  if (command === 'sequence' && args.length === 1) {
    return (await readCatalogCheckpoint(readRegularFile(first, maxCatalogBytes), publicKey())).sequence
  }
  if ((command === 'pack' || command === 'check') && args.length === 2) {
    const release = packageRelease(first, second, command === 'pack')
    return { name: npmPackage(release), ...release }
  }
  if (first && second && ['append', 'revoke', 'floor', 'renew'].includes(command)) {
    return updateCatalog(command, first, second, rest)
  }
  throw new Error(
    'Expected verify-pin, sequence <catalog>, pack|check <archive> <source-sha> or append|renew|revoke|floor <previous-catalog|-> <output> [args]'
  )
}

run(process.argv.slice(2))
  .then((result) => console.log(JSON.stringify(result)))
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'Release command failed')
    process.exitCode = 1
  })
