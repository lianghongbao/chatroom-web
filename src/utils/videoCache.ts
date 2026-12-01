/**
 * 聊天视频的本地缓存 —— 页面侧。
 *
 * 缓存本体在 Service Worker 里（public/sw.js），
 * 这一侧负责把视频拉下来、喂给 <video>。
 *
 * ## 为什么不直接给 <video> 一个缓存地址
 *
 * Chromium 的媒体加载器会**绕过 Service Worker** 直接发
 * `Range: bytes=0-` 请求到网络层 —— 实测（tests/image-cache.test.cjs）
 * 同一个页面上，失败的视频（404）会走进 SW 的 fetch 事件，
 * 成功的视频一次都不进。
 *
 * 就算把请求拦下来也不对：媒体加载器要的是能分片的 206 响应，
 * 而缓存里存的是完整文件，手写 Range 切片容易出
 * 「Content-Range 对不上」这类难查的问题。
 *
 * 所以走另一条路：
 *   1. `fetch(url)` —— **一定**经过 SW 的 fetch 事件，
 *      命中缓存就直接拿本地那份（省流量），没命中就顺便存下来；
 *   2. 拿到 blob 后用 `URL.createObjectURL` 喂给 `<video>`，
 *      播放走本地内存，不碰网络。
 *
 * 代价是整个视频要先下完才能播（不能边下边播），
 * 换来的是「第二次打开同一个会话秒开」。
 */

/** 已经加载过的视频 —— URL → blob 地址。避免同一个视频反复下。 */
const objectUrls = new Map<string, string>()

/** 正在加载中的视频 —— 同一个 URL 只发一次请求。 */
const inflight = new Map<string, Promise<string | null>>()

/**
 * 拿到一个可以直接给 <video src> 用的地址。
 *
 * 返回 null 表示拿不到（网络失败、缓存里没有且下不下来），
 * 这时调用方应该退回用原始 URL。
 */
export async function loadVideo(url: string): Promise<string | null> {
  if (!url) return null

  const cached = objectUrls.get(url)
  if (cached) return cached

  const pending = inflight.get(url)
  if (pending) return pending

  const task = fetchVideo(url)
  inflight.set(url, task)
  try {
    const result = await task
    if (result) objectUrls.set(url, result)
    return result
  } finally {
    inflight.delete(url)
  }
}

/** 真的去拉 —— 走 fetch，命中 SW 缓存就用本地那份。 */
async function fetchVideo(url: string): Promise<string | null> {
  // 先试 cors —— 只有 cors 响应能读到 body。
  //
  // OSS 桶配了 CORS 规则就会带上 `Access-Control-Allow-Origin`
  // （CDN 按配置的 Origin 回，不跟着请求走）。
  // cors 模式下 SW 存进缓存的是完整响应，命中时 body 读得到。
  try {
    const res = await fetch(url)
    if (res.ok) {
      const blob = await res.blob()
      if (blob.size > 0) return URL.createObjectURL(blob)
    }
  } catch {
    // cors 失败 —— 退回 no-cors。
  }

  // 退回 no-cors —— 拿到的是 opaque 响应，body 读不到（blob 是空的）。
  // 这条路只能保证「不报错」，播不了 —— 调用方会退回用原始 URL。
  try {
    const res = await fetch(new Request(url, { mode: 'no-cors' }))
    if (res.type === 'opaque') return null
    const blob = await res.blob()
    if (blob.size === 0) return null
    return URL.createObjectURL(blob)
  } catch {
    return null
  }
}

/**
 * 通知 Service Worker 把这个视频缓存下来。
 *
 * 跟 loadVideo 分开：缓存是「后台慢慢下」，
 * 播放是「现在就要能播」。两件事的时机不一样。
 */
export function cacheVideo(url: string): void {
  if (!url || typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return
  navigator.serviceWorker.ready
    .then((registration) =>
      registration.active?.postMessage({ type: 'cache-video', url }),
    )
    .catch(() => {
      // worker 没起来 —— 没有缓存可管，不用管。
    })
}
