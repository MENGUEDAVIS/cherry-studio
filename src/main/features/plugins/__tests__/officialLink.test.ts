import { expect, it } from 'vitest'

import * as sdk from '@cherrystudio/plugin-sdk/server'
import { instantiatePluginModule } from '@shared/utils/officialPluginModule'

import { allowedImports, linkPluginEntry } from '../package/official/link'

it('uses the host SDK and resolves all bindings before evaluating an entry', () => {
  const from = '@cherrystudio/plugin-sdk/server'
  const host = new Map([[from, sdk]])
  const link = (text: string) => linkPluginEntry(text, allowedImports('server'))
  const entry = link(`import {defineServerPlugin as define} from "${from}";
    const plugin = define({ id: "cherry.test", execution: "trusted-worker" });
    export { plugin, plugin as default };`)
  expect(sdk.isDefinedServerPlugin(instantiatePluginModule(entry, host) as sdk.ServerPluginModule)).toBe(true)
  const missing = link(`import {absent} from "${from}"; throw Error("ran"); export default absent`)
  expect(() => instantiatePluginModule(missing, host)).toThrow('Missing host export')
})

it.each([
  'import x from "node:path"',
  'import x from "@cherrystudio/plugin-sdk/server"',
  'import x from "@cherrystudio/plugin-vcs/contract"',
  'import x from "./other.mjs"',
  'export * from "react"',
  'const load = s => import(s)',
  'const url = import.meta.url'
])('rejects unsupported UI linkage before execution: %s', (statement) => {
  expect(() => linkPluginEntry(statement + '; export default {}', allowedImports('ui'))).toThrow(
    /Unexpected|Unsupported/
  )
})

it.each(['await Promise.resolve()', 'for await (const item of []) {}', 'export default await Promise.resolve({})'])(
  'rejects asynchronous module initialization during linking: %s',
  (source) => {
    const entry = source.startsWith('export') ? source : source + '; export default {}'
    expect(() => linkPluginEntry(entry, allowedImports('server'))).toThrow(SyntaxError)
  }
)

it('leaves await inside async methods intact without executing the entry during linking', async () => {
  const entry = linkPluginEntry('export default async () => await Promise.resolve(42)', allowedImports('ui'))
  const invoke = instantiatePluginModule(entry, new Map()) as () => Promise<number>
  expect(await invoke()).toBe(42)
})
