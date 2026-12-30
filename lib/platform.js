/** Platform gate: Agent Hub supports Linux and Windows hosts. */

export const SUPPORTED_PLATFORMS = ['linux', 'win32']

/** Pure platform check so the failure path can be exercised without a non-Linux host. */
export function isSupportedPlatform(platform = process.platform) {
  return SUPPORTED_PLATFORMS.includes(platform)
}

export function unsupportedPlatformMessage(platform = process.platform) {
  return `Agent Hub 仅支持 Linux 和 Windows 主机（当前平台：${platform}）；未启用业务路由。`
}
