import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { gunzipSync } from 'node:zlib'

import { list } from 'tar'

import { maxArchiveBytes } from './archive'
import type { Release } from './contracts'
import { readOfficialJson } from './manifest'
import { maxTarballBytes, npmPackage } from './trust'

type Identity = Pick<Release, 'pluginId' | 'version' | 'sourceSha'>

export function npmMetadata(target: Identity) {
  return {
    name: npmPackage(target),
    version: target.version,
    repository: { type: 'git', url: 'git+https://github.com/CherryHQ/cherry-studio.git' },
    cherrySource: target.sourceSha
  }
}

export function npmIntegrity(bytes: Uint8Array) {
  return 'sha512-' + createHash('sha512').update(bytes).digest('base64')
}

// Never extract npm files to disk or resolve their dependencies. Only the inner archive reaches installation.
export function unpackNpm(bytes: Buffer, release: Identity & Pick<Release, 'integrity' | 'tarballLength'>) {
  if (
    bytes.length !== release.tarballLength ||
    bytes.length > maxTarballBytes ||
    npmIntegrity(bytes) !== release.integrity
  )
    throw new Error('npm integrity mismatch')
  const tar = gunzipSync(bytes, { maxOutputLength: maxTarballBytes })
  if (!tar.subarray(0, 8).equals(Buffer.from('package/'))) throw new Error('Invalid npm archive')
  const files = new Map<string, Buffer[]>()
  list({
    strict: true,
    sync: true,
    onReadEntry(entry) {
      const limit =
        entry.path === 'package/package.json' ? 4096 : entry.path === 'package/package.cherry' ? maxArchiveBytes : 0
      if (entry.type !== 'File' || files.has(entry.path) || !entry.size || entry.size > limit)
        throw new Error('Unexpected npm entry')
      const chunks: Buffer[] = []
      files.set(entry.path, chunks)
      entry.on('data', (chunk: Buffer) => chunks.push(chunk))
    }
  }).end(tar)
  const metadata = files.get('package/package.json')
  const archive = files.get('package/package.cherry')
  if (
    !metadata ||
    !archive ||
    !isDeepStrictEqual(readOfficialJson(Buffer.concat(metadata), 4096), npmMetadata(release))
  )
    throw new Error('Unexpected npm package identity')
  return Buffer.concat(archive)
}
