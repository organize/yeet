import type { YeetPluginAdapter } from '../unplugin.ts'

import yeet from '../unplugin.ts'

/**
 * Optimize supported Yeet generators during webpack builds. Unsupported calls
 * keep the runtime implementation.
 *
 * @param options - Configure module names or report skipped calls with `onBailout`. Experimental async lowering may change microtask order.
 *
 * @example
 * ```ts
 * import yeet from "@big-time/yeet/unplugin/webpack"
 * const plugins = [yeet({ onBailout: console.warn })]
 * ```
 */
const webpack: YeetPluginAdapter = yeet.webpack

export default webpack
