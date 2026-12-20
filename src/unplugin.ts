import { createUnplugin } from 'unplugin'

import {
  transformYeet,
  type YeetBailout,
  type YeetTransformOptions,
} from './unplugin/transform.ts'

export type { YeetBailout, YeetTransformOptions }
/**
 * Create the optimizer plugin for a specific bundler.
 *
 * @param options - Configure module names or report skipped calls with `onBailout`. Experimental async lowering may change microtask order.
 *
 * @example
 * ```ts
 * import yeet from "@big-time/yeet/unplugin/vite"
 * const plugins = [yeet({ onBailout: console.warn })]
 * ```
 */
export type YeetPluginAdapter = (options?: YeetTransformOptions) => any
export type YeetUnplugin = {
  readonly vite: YeetPluginAdapter
  readonly rollup: YeetPluginAdapter
  readonly webpack: YeetPluginAdapter
  readonly rspack: YeetPluginAdapter
  readonly esbuild: YeetPluginAdapter
  readonly bun: YeetPluginAdapter
  readonly raw: any
}

const INCLUDE = /\.[cm]?[jt]sx?$/

/**
 * Choose a bundler adapter to optimize supported Yeet generators at build time.
 * Unsupported calls keep their runtime behavior.
 *
 * @example
 * ```ts
 * import yeet from "@big-time/yeet/unplugin"
 * const plugins = [yeet.vite()]
 * ```
 */
const yeet: YeetUnplugin = createUnplugin<YeetTransformOptions | undefined>(
  (options = {}) => ({
    name: '@big-time/yeet',
    enforce: 'pre',
    transform: {
      filter: { id: INCLUDE },
      handler(code, id) {
        const result = transformYeet(code, id, options)
        if (result === null) return null
        return { code: result.code, map: result.map as any }
      },
    },
  }),
)

export default yeet
