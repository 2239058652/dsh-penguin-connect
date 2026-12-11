/**
 * 同源路由的信任闸：只接受本机回环 origin 的请求。
 *
 * 路由挂在 DSH 自己的 webServer 上，与 GUI 同端口。127.0.0.1 的绑定本身不是信任边界
 * （本机任意进程、以及 DNS-rebinding 页面都能打到 127.0.0.1），所以写凭证/写模型开关
 * 这类路由还要看 Host 与 Origin。
 *
 * 与 `dsh-codearts-connect/loopback` 同一套判定，值也一样 —— 两个插件的卡片在同一个
 * 页面里发起请求，口径不能不一致。两处没有共享依赖：**改这里时要手工同步
 * `dsh-codearts-connect/src/loopback.ts`**（反之亦然）。
 *
 * @module dsh-penguin-connect/loopback
 */

/**
 * 可以作为本机身份的主机名。
 *
 * `0.0.0.0` 与 `::` 故意不收：它们是通配**绑定**地址，不是回环身份，
 * 出现在 Host 头里说明这条请求没走回环接口。
 */
export const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

/**
 * 去掉 Host 头里的可选 `:port`，对 IPv6 方括号形式也能正确截断。
 * @param {string} host - Host 头值。
 * @returns {string}
 */
export function hostnameOfHost(host) {
  let hostname = host.trim().toLowerCase()
  if (hostname.startsWith('[')) {
    const end = hostname.indexOf(']')
    return end === -1 ? hostname : hostname.slice(0, end + 1)
  }
  // 只有「单冒号 + 数字」才是端口；多冒号的是（未加方括号的）IPv6，不能截。
  const colon = hostname.lastIndexOf(':')
  if (colon !== -1 && !hostname.slice(0, colon).includes(':') && /^\d+$/.test(hostname.slice(colon + 1))) {
    hostname = hostname.slice(0, colon)
  }
  return hostname
}

/**
 * Host 头是否指向回环接口。
 *
 * DNS-rebinding 页面会用攻击者域名做 Host，这里直接否掉。
 *
 * @param {string | undefined} host - Host 头值。
 * @returns {boolean}
 */
export function hostIsLoopback(host) {
  if (host === undefined || host.trim() === '') return false
  return LOOPBACK_HOSTS.has(hostnameOfHost(host))
}

/**
 * 浏览器带来的 Origin（存在时）必须是回环；非浏览器客户端不发 Origin，放行。
 * @param {string | undefined} origin - Origin 头值。
 * @returns {boolean}
 */
export function originIsLoopback(origin) {
  if (origin === undefined || origin.trim() === '') return true
  try {
    const { hostname } = new URL(origin)
    return LOOPBACK_HOSTS.has(hostname) || hostname === '::1'
  } catch {
    return false
  }
}

/**
 * 一条请求是否来自本机同源页面（Host + Origin 双校验）。
 * @param {{ headers: { host?: string, origin?: string } }} req - Node 请求对象。
 * @returns {boolean}
 */
export function localSameOrigin(req) {
  return hostIsLoopback(req.headers.host) && originIsLoopback(req.headers.origin)
}