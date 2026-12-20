/** Platform gate: Agent Hub v1 runs on Linux hosts only. */

export const SUPPORTED_PLATFORM = 'linux'

/** Pure platform check so the failure path can be exercised without a non-Linux host. */
export function isSupportedPlatform(platform = process.platform) {
  return platform === SUPPORTED_PLATFORM
}

export function unsupportedPlatformMessage(platform = process.platform) {
  return `Agent Hub v1 仅支持 Linux 主机（当前平台：${platform}）；未启用业务路由。`
}
