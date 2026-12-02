/**
 * 聊天图片 / 视频的本地缓存。
 *
 * 只拦**跨域**的图片 / 视频请求（OSS / CDN）：
 *   - 应用自己的资源不缓存 —— 开发期改了资源不会被旧缓存挡住
 *   - 同源资源本来就有 HTTP 缓存，用不着再存一份
 *
 * 跨域资源在 Service Worker 里是 **opaque 响应**：status 是 0、ok 是 false、
 * body 读不到。所以不能用 res.ok 判断成败 —— 一律当成功存下来，
 * 真加载失败（比如 404）由页面侧的 onError 通知这里删掉。
 * Chromium 给每条 opaque 响应按 ~8MB 记账，所以条数上限不能大。
 *
 * **按用户分桶**：worker 只看到资源请求，不知道现在是谁登录的，
 * 由页面通过 postMessage 告知（见 'owner' 消息）。
 */

// 缓存名前缀。页面侧（src/utils/imageCache.ts）按这个前缀找缓存。
const CACHE_PREFIX = 'chatroom-img-'

// 缓存桶的版本号。跟页面侧的 CACHE_VERSION 对齐 —— 改结构就升版本。
const CACHE_VERSION = 'v2'

// 最多缓存多少张图。按条数算而不是按字节 —— opaque 响应读不到真实大小。
// 60 条 × ~8MB 记账 ≈ 480MB 配额。
const MAX_ENTRIES = 60

// 视频桶前缀。视频单独一个桶：体积和淘汰策略都跟图片不一样。
const VIDEO_CACHE_PREFIX = 'chatroom-video-'

// 视频桶的版本号。跟页面侧的 VIDEO_CACHE_VERSION 对齐。
const VIDEO_CACHE_VERSION = 'v1'

// 最多缓存多少个视频。比图片少一半 —— 视频占地方。
const MAX_VIDEO_ENTRIES = 20

/**
 * 当前登录用户的 uid —— 决定资源进哪个桶。
 *
 * 空串表示「没人登录」，这时进来的请求不缓存：
 * 存进匿名桶的话，下一个人登录就会捡到这些资源。
 */
let currentOwner = ''

/** 某用户的图片桶名。跟页面侧的 cacheNameFor 一致。 */
function cacheNameFor(owner) {
  return `${CACHE_PREFIX}${CACHE_VERSION}-${owner}`
}

/** 某用户的视频桶名。跟页面侧的 videoCacheNameFor 一致。 */
function videoCacheNameFor(owner) {
  return `${VIDEO_CACHE_PREFIX}${VIDEO_CACHE_VERSION}-${owner}`
}

self.addEventListener('install', (event) => {
  // 装完立刻接管 —— 不用等用户下次刷新才开始缓存。
  event.waitUntil(self.skipWaiting())
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      // 旧版本缓存删掉 —— 缓存结构变了，老数据对不上。
      //
      // 图片桶和视频桶都要清 —— 只清图片桶的话，改了视频缓存结构之后
      // 老视频桶会一直留在那儿，占着配额，里面的数据还跟新结构对不上。
      const names = await caches.keys()
      const stale = names.filter(
        (n) =>
          // 图片桶：前缀对但版本号不对的。
          (n.startsWith(CACHE_PREFIX) && !n.startsWith(`${CACHE_PREFIX}${CACHE_VERSION}-`)) ||
          // 视频桶：同上。
          (n.startsWith(VIDEO_CACHE_PREFIX) && !n.startsWith(`${VIDEO_CACHE_PREFIX}${VIDEO_CACHE_VERSION}-`)),
      )
      await Promise.all(stale.map((n) => caches.delete(n)))
      await self.clients.claim()
    })(),
  )
})

self.addEventListener('fetch', (event) => {
  const request = event.request
  if (request.method !== 'GET') return
  if (new URL(request.url).origin === self.location.origin) return

  // 图片 —— <img> 的请求，destination 是 'image'。
  if (request.destination === 'image') {
    event.respondWith(serveImage(request))
    return
  }

  // 视频 —— 页面用 fetch() 拉的（destination 是 ''）。
  //
  // 不认 <video> 自己的请求（destination 是 'video'）：Chromium 的媒体加载器
  // 会绕过 Service Worker 直接发 `Range: bytes=0-` 到网络层。
  // 详见 serveVideo 上面的说明。
  if (isVideoUrl(request)) {
    event.respondWith(serveVideo(request))
  }
})

// 页面发来的消息。
self.addEventListener('message', (event) => {
  const data = event.data
  if (!data) return

  // 页面告知「现在是谁登录的」—— 换账号时切桶。
  if (data.type === 'owner') {
    currentOwner = typeof data.userId === 'string' ? data.userId : ''
    event.waitUntil(Promise.resolve())
    return
  }

  // 页面通知：「这个资源加载失败了，从缓存里删掉」。
  if (data.type === 'evict') {
    event.waitUntil(evict(data.url))
  }

  // 页面通知：「把这个视频缓存下来」。
  if (data.type === 'cache-video') {
    event.waitUntil(cacheVideo(data.url))
  }
})

/**
 * 视频缓存 —— 靠**页面 fetch** 这条路。
 *
 * 为什么不能像图片那样靠 <video> 自己的请求：
 *
 * `<video>` 加载媒体时，Chromium 的媒体加载器会**绕过 Service Worker**
 * 直接发 `Range: bytes=0-` 到网络层 —— 成功的视频一次都不进 SW 的 fetch 事件。
 *
 * 就算拦下来也不对：媒体加载器要能分片的 206 响应，
 * 而缓存里存的是完整文件，手写 Range 切片容易出「Content-Range 对不上」。
 *
 * 所以走另一条路：
 *   1. 页面侧 `fetch(url)` —— 一定经过 SW 的 fetch 事件，
 *      命中缓存就用本地那份，没命中就顺便存下来；
 *   2. 页面拿到 blob 后用 `URL.createObjectURL` 喂给 `<video>`，
 *      播放走本地内存，不碰网络。
 *
 * 代价是整个视频要先下完才能播（不能边下边播），
 * 换来的是「第二次打开同一个会话秒开」。
 *
 * ## 为什么用 cors 而不是 no-cors
 *
 * no-cors 拿到的是 **opaque 响应** —— body 读不到，
 * 页面那边 blob() 出来是 0 字节，播不了。
 *
 * cors 模式能拿到完整 body，但要求服务端发 CORS 头。
 * OSS 桶配了 CORS 规则就会带上 `Access-Control-Allow-Origin`
 * （CDN 会按配置的 Origin 回，不跟着请求走）。
 *
 * 所以：**优先 cors，失败退回 no-cors**。
 * 退回 no-cors 拿到的空 body 存进缓存也没用（播不了），
 * 但至少页面不会因为这次失败而卡住 —— 它会退回用原始 URL 播。
 */

/**
 * 这个请求是不是要当成视频处理。
 *
 * 靠 URL 后缀判断 —— fetch 出来的请求 destination 是空的，
 * 没有别的标识能认出它是视频。
 */
function isVideoUrl(request) {
  return /\.(mp4|webm|mov|m4v|ogg|ogv)(\?|#|$)/i.test(request.url)
}

/**
 * 取一个视频（页面 fetch 过来的）：本地有就本地给，没有就下载并存下来。
 *
 * 跟图片一样的 cache-first，只是存在另一个桶里。
 */
async function serveVideo(request) {
  // 没人登录 —— 直接放行，不进缓存。
  if (!currentOwner) return fetch(request)

  const cache = await caches.open(videoCacheNameFor(currentOwner))
  const cached = await cache.match(request.url)
  // 命中缓存就直接给 —— 存进去的是 cors 响应，body 读得到。
  if (cached) return cached

  const response = await fetchVideo(request)
  if (!response) return fetch(request)
  // opaque 响应不能存 —— body 是空的，存进去占着配额不干活，
  // 还会覆盖掉已经存好的 cors 响应，之后离线打开就是播不出。
  // 所以 opaque 只回给页面，不入库。
  if (response.type !== 'opaque') {
    await store(cache, request.url, response.clone(), MAX_VIDEO_ENTRIES)
    await notifyCacheChanged()
  }
  return response
}

/**
 * 拉一个视频 —— 先试 cors（body 读得到），失败退回 no-cors。
 *
 * cors 模式要求服务端发 CORS 头。OSS 桶配了 CORS 规则就会有；
 * 没配的话 cors 会失败（TypeError: Failed to fetch），
 * 这时退回 no-cors —— 至少还有个响应，页面那边会用原始 URL 播。
 */
async function fetchVideo(request) {
  try {
    const res = await fetch(request)
    if (res.ok || res.type !== 'opaque') return res
    return res
  } catch {
    // cors 失败 —— 退回 no-cors。
  }
  try {
    return await fetch(new Request(request.url, { mode: 'no-cors' }))
  } catch {
    return null
  }
}

/**
 * 取一张跨域图片：本地有就本地给，没有就下载并顺手存下来。
 *
 * cache-first —— 图片地址是不变的，缓存命中就是命中，
 * 没必要每次都回源校验一遍。
 */
async function serveImage(request) {
  // 没人登录 —— 直接放行，不进缓存。
  //
  // 这样「当前用户桶」里的资源就一定属于当前用户：
  // 登出后再打开聊天页看到的老资源不会被算到新人头上。
  if (!currentOwner) return fetch(request)

  const cache = await caches.open(cacheNameFor(currentOwner))
  const cached = await cache.match(request)
  if (cached) return cached

  const response = await fetch(request)
  // opaque 响应（跨域资源）status 为 0、ok 为 false —— 只能靠 type 区分。
  if (response.type === 'opaque' || response.ok) {
    await store(cache, request, response.clone(), MAX_ENTRIES)
    await notifyCacheChanged()
  }
  return response
}

/**
 * 存进缓存。
 *
 * 配额满了（QuotaExceededError）就先腾一批地方再试一次；
 * 还是放不下就算了 —— 资源照常显示，只是这次没进缓存。
 */
async function store(cache, request, response, maxEntries) {
  try {
    await cache.put(request, response)
  } catch {
    await evictOldest(cache, Math.ceil(maxEntries / 4))
    try {
      await cache.put(request, response)
    } catch {
      // 存不下了 —— 放弃这一条，不影响显示。
    }
  }
  await trim(cache, maxEntries)
}

/**
 * 把一个视频存进本地缓存。
 *
 * 由页面通过 postMessage 触发（'cache-video'）。
 * 视频不比图片小很多，所以条数上限比图片少一半。
 */
async function cacheVideo(url) {
  if (!url || !currentOwner) return

  const cache = await caches.open(videoCacheNameFor(currentOwner))
  // 已经在缓存里了 —— 不用重复下。
  if (await cache.match(url)) return

  // 优先 cors —— opaque 响应存进去 body 是空的，播不了。
  const response = await fetchVideo(new Request(url))
  if (!response) return
  // opaque 响应存了也没用（body 空）—— 别浪费配额。
  if (response.type === 'opaque') return

  await store(cache, url, response.clone(), MAX_VIDEO_ENTRIES)
  await notifyCacheChanged()
}

/**
 * 告诉所有打开的页面「缓存变了」。
 *
 * 资料页上那个「清理缓存（N 图 · M 视频）」的数字是数出来的，
 * 不通知的话就是进页面那一刻的快照 —— 用户在会话里看视频，
 * 回到资料页数字还是老的，看起来像「缓存没生效」。
 *
 * 用 BroadcastChannel：worker 和页面是同一个 origin，能通。
 * 也顺带 postMessage 一次给当前聚焦的页面 ——
 * BroadcastChannel 在 worker 刚激活、页面还没订阅时可能漏掉。
 */
async function notifyCacheChanged() {
  const clients = await self.clients.matchAll({ includeUncontrolled: true, type: 'window' })
  for (const client of clients) {
    client.postMessage({ type: 'cache-changed' })
  }
  try {
    const channel = new BroadcastChannel('chatroom-cache')
    channel.postMessage({ type: 'cache-changed' })
    channel.close()
  } catch {
    // BroadcastChannel 不可用 —— postMessage 那条路已经发出去了。
  }
}

/**
 * 删掉最老的一批。
 *
 * Cache API 的 keys() 按写入顺序返回，队首就是最老的 ——
 * 先进先出地腾地方。
 */
async function evictOldest(cache, count) {
  const keys = await cache.keys()
  await Promise.all(keys.slice(0, count).map((key) => cache.delete(key)))
}

// 超过上限就从头删。
async function trim(cache, maxEntries) {
  const keys = await cache.keys()
  if (keys.length <= maxEntries) return
  await evictOldest(cache, keys.length - maxEntries)
}

// 页面通知的清理：把一个坏资源从缓存里删掉。
async function evict(url) {
  if (!url) return
  // 坏资源可能存在**别的**用户的桶里 —— 比如换账号后才发现在旧账号下裂了。
  // 所有桶都查一遍，别漏。图片桶和视频桶都要查。
  const names = await caches.keys()
  await Promise.all(
    names
      .filter(
        (name) =>
          name.startsWith(`${CACHE_PREFIX}${CACHE_VERSION}-`) ||
          name.startsWith(`${VIDEO_CACHE_PREFIX}${VIDEO_CACHE_VERSION}-`),
      )
      .map(async (name) => {
        const cache = await caches.open(name)
        await cache.delete(url)
      }),
  )
  await notifyCacheChanged()
}
