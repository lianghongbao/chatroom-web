/**
 * 聊天图片 / 视频的本地缓存。
 *
 * 图片和视频存在 OSS/CDN 上，地址每次上传都是新的（object key 里带唯一 id），
 * 同一个地址永远指向同一份内容 —— 缓存多久都不会拿到旧内容。
 *
 * 只拦**跨域**的图片 / 视频请求（OSS / CDN）：
 *   - 应用自己的资源（图标之类）不缓存 —— 开发期改了资源不会被旧缓存挡住
 *   - 同源资源本来就有 HTTP 缓存，用不着在这里再存一份
 *
 * 跨域资源在 Service Worker 里拿到的是 **opaque 响应**：
 *   - status 是 0、ok 是 false，body 也读不到
 *   - 所以**不能**用 res.ok 判断成败 —— 一律当成功存下来；
 *     真加载失败（比如 404）由页面侧的 onError 通知这里删掉
 *   - Chromium 给每条 opaque 响应按 ~8MB 记账（防跨域体积泄漏），
 *     所以条数上限不能大 —— 见 MAX_ENTRIES
 *
 * **按用户分桶**：worker 自己不知道现在是谁登录的（它只看到资源请求），
 * 由页面通过 postMessage 告知（见 'owner' 消息）。不同用户的资源进不同的桶，
 * 免得同一台机器上换个账号登录就能命中上一个账号的缓存。
 */

// 缓存名前缀。页面侧（src/utils/imageCache.ts）按这个前缀找缓存。
const CACHE_PREFIX = 'chatroom-img-'

// 缓存桶的版本号。跟页面侧的 CACHE_VERSION 对齐 ——
// 分桶是结构性改动，老的 v1 桶（全局一个）不能继续用。
const CACHE_VERSION = 'v2'

// 最多缓存多少个资源。
//
// 上限按条数算而不是按字节 —— opaque 响应读不到真实大小。
// 60 条 × ~8MB 记账 ≈ 480MB 配额占用，手机上还能接受。
const MAX_ENTRIES = 60

// 视频最多缓存多少个。
//
// 视频比图片大得多（5MB 上限 vs 10MB，但典型体积差得更远），
// 而且 <video> 的 Range 请求会命中缓存里的**部分**响应 ——
// 视频播放是分片拉取的，不是一次性下完。
//
// 单独给视频一个桶：视频和图片的淘汰策略不一样
// （视频占地方，该早点腾；图片小，可以多留）。
const VIDEO_CACHE_PREFIX = 'chatroom-video-'

// 视频桶的版本号。跟页面侧的 VIDEO_CACHE_VERSION 对齐。
const VIDEO_CACHE_VERSION = 'v1'

// 最多缓存多少个视频。
//
// 比图片少一半 —— 视频占地方。
const MAX_VIDEO_ENTRIES = 20

/**
 * 当前登录用户的 uid —— 决定图片进哪个桶。
 *
 * 空串表示「没人登录」。这时进来的图片请求**不缓存**：
 * 缓存是按人分的，没人时存进去算谁的？存进一个匿名桶的话，
 * 下一个人登录就会捡到这些图 —— 那正是分桶要避免的事。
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
      // 旧版本缓存删掉 —— 改了缓存逻辑后老数据格式对不上。
      //
      // v1 是「全局一个桶」的结构，跟现在的按用户分桶不兼容，
      // 里面的图属于谁已经分不清了，直接清掉。
      const names = await caches.keys()
      await Promise.all(
        names
          .filter((n) => n.startsWith(CACHE_PREFIX) && !n.startsWith(`${CACHE_PREFIX}${CACHE_VERSION}-`))
          .map((n) => caches.delete(n)),
      )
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
  // 为什么只认 fetch、不认 <video> 的请求（destination 是 'video'）：
  // Chromium 的媒体加载器会**绕过 Service Worker** 直接发
  // `Range: bytes=0-` 到网络层 —— 实测同一个页面上，
  // 失败的视频（404）会走进 SW 的 fetch 事件，成功的视频一次都不进。
  // 就算拦下来也不对：媒体加载器要能分片的 206 响应，
  // 而缓存里存的是完整文件，手写 Range 切片容易出
  // 「Content-Range 对不上」这类难查的问题。
  //
  // 所以走另一条路：页面 fetch 整个视频（这个请求一定经过 SW），
  // 拿到 blob 用 object URL 喂给 <video>。详见 serveVideo 上面的说明。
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
  //
  // 走消息而不是 fetch 事件 —— 媒体的 Range 请求绕过 SW，
  // 只能由页面主动来取（见 serveVideo 上面的说明）。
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
 * 直接发 `Range: bytes=0-` 请求到网络层。实测（tests/image-cache.test.cjs）：
 * 同一个页面上，失败的视频（404）会走进 SW 的 fetch 事件，
 * 成功的视频**一次都不进** —— 请求压根没经过 SW。
 *
 * 就算把请求拦下来也不对：媒体加载器要的是能分片的 206 响应，
 * 而缓存里存的是完整文件，手写 Range 切片容易出「Content-Range 对不上」
 * 这类难查的问题。
 *
 * 所以改成另一条路：
 *   1. 页面侧 `fetch(url)` —— **一定**经过 SW 的 fetch 事件，
 *      命中缓存就直接拿本地那份（省流量），没命中就顺便存下来；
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
 * 缓存里存的也是那份空 body，下次命中还是空的。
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
  // opaque 响应**不能存** —— 它的 body 是空的，存进去等于占着配额不干活。
  //
  // 更糟的是它会**覆盖掉**已经存好的 cors 响应：
  // 同一个 URL 先命中缓存（cors 200）就没事，
  // 但换个页面再取一次时如果 cors 失败退回 no-cors，
  // opaque 这条就把好数据顶掉了 —— 之后离线打开就是播不出。
  //
  // 所以 opaque 只回给页面，不入库。
  if (response.type !== 'opaque') {
    await store(cache, request.url, response.clone(), MAX_VIDEO_ENTRIES)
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
  // 坏资源可能存在**别的**用户的桶里 —— 比如换账号后才发现之前那个裂了。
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
}
