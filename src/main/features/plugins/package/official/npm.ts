import { createHash } from 'node:crypto'
import { gunzipSync } from 'node:zlib'

import { list } from 'tar'
import * as z from 'zod'

import { maxArchiveBytes } from './archive'
import type { Release } from './contracts'
import { readOfficialJson } from './manifest'
import { maxTarballBytes, npmPackage } from './trust'

export function npmIntegrity(bytes: Uint8Array) {
  return 'sha512-' + createHash('sha512').update(bytes).digest('base64')
}

// Never extract npm files to disk or resolve their dependencies. Only the inner archive reaches installation.
export function readNpmTarball(bytes: Buffer) {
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
  if (!metadata || !archive) throw new Error('Unexpected npm entries')
  return { metadata: readOfficialJson(Buffer.concat(metadata), 4096), archive: Buffer.concat(archive) }
}

const identity = z.object({ name: z.string(), version: z.string() })

export function unpackNpm(
  bytes: Buffer,
  release: Pick<Release, 'pluginId' | 'version' | 'integrity' | 'tarballLength'>
) {
  if (
    bytes.length !== release.tarballLength ||
    bytes.length > maxTarballBytes ||
    npmIntegrity(bytes) !== release.integrity
  )
    throw new Error('npm integrity mismatch')
  const { metadata, archive } = readNpmTarball(bytes)
  const result = identity.safeParse(metadata)
  if (!result.success || result.data.name !== npmPackage(release) || result.data.version !== release.version)
    throw new Error('Unexpected npm package identity')
  return archive
}
