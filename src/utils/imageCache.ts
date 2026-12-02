/**
 * 聊天图片 / 视频的本地缓存 —— 页面侧。
 *
 * 缓存本体在 Service Worker 里（public/sw.js），
 * 这一侧只做三件事：注册 worker、告诉 worker 当前是谁、清缓存。
 */

/** 图片缓存名前缀。跟 sw.js 里的 CACHE_PREFIX 对齐。 */
const CACHE_PREFIX = 'chatroom-img-'

/** 图片缓存桶的版本号。改了缓存结构就升版本，老桶会被 worker 清掉。 */
const CACHE_VERSION = 'v2'

/** 视频缓存名前缀。跟 sw.js 里的 VIDEO_CACHE_PREFIX 对齐。 */
const VIDEO_CACHE_PREFIX = 'chatroom-video-'

/** 视频缓存桶的版本号。跟 sw.js 里的 VIDEO_CACHE_VERSION 对齐。 */
const VIDEO_CACHE_VERSION = 'v1'

/**
 * 桶名 —— 按用户分桶。
 *
 * 缓存是**浏览器本地**的，不随账号走：同一台机器上 A 账号登录时缓存的图，
 * B 账号登录后照样能命中（Service Worker 是 cache-first，命中就不发网络请求）——
 * 那是另一个账号的聊天记录里的图，不该让 B 看见。
 */
function cacheNameFor(userId: string): string {
  return `${CACHE_PREFIX}${CACHE_VERSION}-${userId}`
}

/**
 * 视频桶名 —— 按用户分桶，规则跟图片桶一样。
 *
 * 视频单独一个桶：体积和淘汰策略都跟图片不一样，混在一个桶里视频会把图片全挤掉。
 */
function videoCacheNameFor(userId: string): string {
  return `${VIDEO_CACHE_PREFIX}${VIDEO_CACHE_VERSION}-${userId}`
}

/**
 * 注册 Service Worker。
 *
 * 注册失败（浏览器不支持 / 非 https / 策略限制）不影响使用 ——
 * 只是图片没有本地缓存而已。
 */
export function registerImageCache(): void {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {
      // 忽略：没有 Service Worker 也能正常聊天。
    })
  })
}

/**
 * 把当前登录用户告诉 Service Worker。
 *
 * worker 只看到图片请求，不知道现在是谁登录的，所以由页面主动告知、worker 据此选桶。
 * 登出 / 换账号时都要调（传空串表示「没人登录」），不然上一个用户的图片请求
 * 会被存进新用户的桶里。
 */
export function syncImageCacheOwner(userId: string | null | undefined): void {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return
  navigator.serviceWorker.ready
    .then((registration) => registration.active?.postMessage({ type: 'owner', userId: userId ?? '' }))
    .catch(() => {
      // worker 没起来 —— 没有缓存可管，不用管。
    })
}

/**
 * 把一个加载失败的媒体（图片 / 视频）从本地缓存里踢掉。
 *
 * 跨域资源在 Service Worker 里是 opaque 响应，读不到状态码 —— 404 也会被当成
 * 「成功」存下来，之后每次打开都是裂图 / 播不出。页面这边能看见 img / video 的
 * error 事件，由它来清理。worker 侧同时查图片桶和视频桶 —— URL 是什么类型它不知道。
 */
export function evictImage(url: string): void {
  if (!url || !('serviceWorker' in navigator)) return
  navigator.serviceWorker.ready
    .then((registration) => registration.active?.postMessage({ type: 'evict', url }))
    .catch(() => {
      // worker 没起来 —— 没有缓存可清，不用管。
    })
}

/**
 * 本地缓存里现在有几张图 —— **只算这个用户自己的**。
 *
 * userId 是当前登录用户的 uid；没登录传空 —— 没有用户就没有桶，返回 0。
 */
export async function imageCacheCount(userId: string | null | undefined): Promise<number> {
  if (typeof window === 'undefined' || !('caches' in window)) return 0
  if (!userId) return 0
  const cache = await caches.open(cacheNameFor(userId))
  return (await cache.keys()).length
}

/** 本地缓存里现在有几个视频 —— **只算这个用户自己的**。 */
export async function videoCacheCount(userId: string | null | undefined): Promise<number> {
  if (typeof window === 'undefined' || !('caches' in window)) return 0
  if (!userId) return 0
  const cache = await caches.open(videoCacheNameFor(userId))
  return (await cache.keys()).length
}

/**
 * 订阅「缓存变了」的通知。
 *
 * worker 存进去一条视频、图片缓存淘汰掉一条之后会通知页面。
 * 资料页上那个「清理缓存（N 图 · M 视频）」靠这个保持实时 ——
 * 不订阅的话数字就是进页面那一刻的快照，用户看完视频回来数字还是老的，
 * 看起来像缓存没生效。
 *
 * 返回取消订阅的函数。
 */
export function onCacheChanged(handler: () => void): () => void {
  if (typeof window === 'undefined') return () => {}

  // 页面直接收到的 worker 消息。
  const onMessage = (event: MessageEvent) => {
    if ((event.data as { type?: string } | undefined)?.type === 'cache-changed') handler()
  }
  navigator.serviceWorker?.addEventListener('message', onMessage)

  // worker 用 BroadcastChannel 发的 —— 页面和 worker 同一个 origin，能通。
  let channel: BroadcastChannel | null = null
  const onChannelMessage = (event: MessageEvent) => {
    if ((event.data as { type?: string } | undefined)?.type === 'cache-changed') handler()
  }
  try {
    channel = new BroadcastChannel('chatroom-cache')
    channel.addEventListener('message', onChannelMessage)
  } catch {
    // BroadcastChannel 不可用 —— 只靠 postMessage 那条路。
  }

  return () => {
    navigator.serviceWorker?.removeEventListener('message', onMessage)
    channel?.removeEventListener('message', onChannelMessage)
    channel?.close()
  }
}

/**
 * 清空本地图片缓存 —— **只清这个用户自己的**。
 *
 * 别的用户的缓存留着 —— 那是别人的聊天记录里的图，当前用户没理由也不能替他清。
 */
export async function clearImageCache(userId: string | null | undefined): Promise<void> {
  if (typeof window === 'undefined' || !('caches' in window)) return
  if (!userId) return
  await caches.delete(cacheNameFor(userId))
}

/** 清空本地视频缓存 —— **只清这个用户自己的**。 */
export async function clearVideoCache(userId: string | null | undefined): Promise<void> {
  if (typeof window === 'undefined' || !('caches' in window)) return
  if (!userId) return
  await caches.delete(videoCacheNameFor(userId))
}
