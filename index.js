/**
 * DSH Agent Hub — Host plugin entry.
 *
 * Registers `/agent-hub/*` HTTP routes, initializes the persistence layer and
 * wires definitions integrity, ACP probing and handoff services. The web
 * client panel lives in `client.js`; this file is the full host surface
 * (Linux and Windows).
 */
import { Config, resolveConfig } from './lib/config.js'
import { DefinitionsManager } from './lib/definitions.js'
import { HandoffService } from './lib/handoff.js'
import { HubHttp, unsupportedPlatformHandler } from './lib/hub.js'
import { isSupportedPlatform, unsupportedPlatformMessage } from './lib/platform.js'
import { AcpDetection } from './lib/acp-agents.js'
import { ProbeManager } from './lib/probe.js'
import { HubRuntime } from './lib/runtime.js'
import { HubStore } from './lib/store.js'
import { readDshModelCatalog } from './lib/models.js'

export const name = 'dsh-plugin-agent-hub'
export const inject = ['webServer']
export { Config }

function hostLogger(ctx) {
  return {
    info: (...args) => {
      try { ctx.logger?.info?.(...args) } catch { /* ignore */ }
    },
    warn: (...args) => {
      try { ctx.logger?.warn?.(...args) } catch { /* ignore */ }
    },
    error: (...args) => {
      try { ctx.logger?.error?.(...args) } catch { /* ignore */ }
    },
  }
}

/**
 * Host plugin entry. Throws when configuration or initialization fails, so the
 * Loader reports the failure instead of running a half-initialized hub.
 */
export async function apply(ctx, rawConfig) {
  const logger = hostLogger(ctx)

  if (!isSupportedPlatform()) {
    logger.error(unsupportedPlatformMessage())
    ctx.effect(() => ctx.get('webServer').register({
      kind: 'prefix',
      path: '/agent-hub',
      auth: 'required',
      handler: unsupportedPlatformHandler(logger),
    }), 'agent-hub: unsupported-platform route')
    return
  }

  const config = resolveConfig(ctx, rawConfig)
  const services = {}
  const getService = serviceName => {
    if (serviceName === '__hubDefinitions') return services.definitions
    return ctx.get(serviceName)
  }

  const store = new HubStore({ config, getService, logger })
  try {
    await store.init()
    // A locked second instance must never write the shared logs; keep every wired
    // service on a no-op logger even if a future code path calls store.log directly.
    const serviceLog = store.locked
      ? { info: () => {}, warn: () => {}, error: () => {} }
      : store.log
    const definitions = new DefinitionsManager({
      dataDir: config.dataDir,
      firstBoot: store.firstBoot,
      log: (level, message) => {
        const write = level === 'ERROR'
          ? serviceLog.error.bind(serviceLog)
          : level === 'WARN'
            ? serviceLog.warn.bind(serviceLog)
            : serviceLog.info.bind(serviceLog)
        write(message)
      },
      readOnly: store.locked,
    })
    services.definitions = definitions
    await definitions.init()
    for (const warning of definitions.warnings) store.warnings.push(warning)

    const probe = new ProbeManager({ log: serviceLog })
    const acpDetector = new AcpDetection({ log: serviceLog })
    const handoff = new HandoffService({ store, getService, config, log: serviceLog })
    let runtime = null
    const http = new HubHttp({
      store,
      definitions,
      probe,
      handoff,
      acpDetector,
      config,
      log: serviceLog,
      getModelCatalog: () => readDshModelCatalog(ctx),
      getRuntime: () => runtime,
    })
    if (!store.locked) {
      runtime = new HubRuntime({ ctx, store, config, log: serviceLog, definitions })
      store.runtime = runtime
    }

    ctx.effect(() => ctx.get('webServer').register({
      kind: 'prefix',
      path: '/agent-hub',
      auth: 'required',
      handler: http.handler(),
    }), 'agent-hub: http routes')
    if (runtime) {
      try {
        await runtime.init()
      } catch (error) {
        store.runtime = null
        await runtime.close().catch(() => {})
        throw error
      }
    }
    ctx.effect(() => async () => {
      if (runtime) await runtime.close().catch(() => {})
      store.runtime = null
      await store.close().catch(() => {})
    }, 'agent-hub: store')
  } catch (error) {
    await store.close().catch(() => {})
    throw error
  }
}
