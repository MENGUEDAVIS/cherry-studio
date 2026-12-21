import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

import { maxArchiveBytes } from '../../src/main/features/plugins/package/official/archive'
import { packageDirectory, readRegularFile, verifyPackage } from './package'
import { releaseTarget } from './target'

const [id, output] = process.argv.slice(2)
if (!id || !output || process.argv.length !== 4) throw new Error('Expected <plugin-id> <output-directory>')
const target = releaseTarget(id)
const work = mkdtempSync(join(tmpdir(), 'plugin-release-'))

function build() {
  const dir = mkdtempSync(join(work, 'build-'))
  execFileSync('pnpm', ['--dir', target.directory, 'run', 'build'], {
    env: { ...process.env, CHERRY_PLUGIN_OUT_DIR: dir },
    stdio: 'inherit'
  })
  const packed = packageDirectory(dir, mkdtempSync(join(work, 'pack-')))
  target.check(packed.inventory)
  return packed
}

try {
  const first = build()
  const second = build()
  const bytes = readRegularFile(first.path, maxArchiveBytes)
  if (!bytes.equals(readRegularFile(second.path, maxArchiveBytes))) throw new Error('Plugin archives differ')
  verifyPackage(second.path, first.sha256)
  mkdirSync(output)
  writeFileSync(join(output, basename(first.path)), bytes, { flag: 'wx' })
  console.log(first.sha256)
} finally {
  rmSync(work, { recursive: true, force: true })
}
