import type { YeetPluginAdapter } from '../unplugin.ts'

import yeet from '../unplugin.ts'

/**
 * Optimize supported Yeet generators during Vite builds. Unsupported calls
 * keep the runtime implementation.
 *
 * @param options - Configure module names or report skipped calls with `onBailout`. Experimental async lowering may change microtask order.
 *
 * @example
 * ```ts
 * import yeet from "@big-time/yeet/unplugin/vite"
 * const plugins = [yeet({ onBailout: console.warn })]
 * ```
 */
const vite: YeetPluginAdapter = yeet.vite

export default vite
