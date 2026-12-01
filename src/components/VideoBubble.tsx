/**
 * 视频消息气泡里的 <video>。
 *
 * 为什么不直接写 `<video src={url}>`：
 *
 * Chromium 的媒体加载器会**绕过 Service Worker** 直接发
 * `Range: bytes=0-` 请求到网络层 —— 实测（tests/image-cache.test.cjs）
 * 同一个页面上，失败的视频（404）会走进 SW 的 fetch 事件，
 * 成功的视频一次都不进。
 *
 * 也就是说直接给 src，本地缓存对视频**完全不生效**。
 *
 * 所以这里先 `fetch(url)`（一定经过 SW，命中缓存就用本地那份），
 * 拿到 blob 再用 object URL 喂给 <video>。
 *
 * 代价是整个视频要先下完才能播，不能边下边播。
 */
import { useEffect, useState } from 'react'
import { cacheVideo, loadVideo } from '../utils/videoCache'
import { evictImage } from '../utils/imageCache'

interface VideoBubbleProps {
  /** 视频地址（OSS / CDN 上的完整 URL）。 */
  src: string
}

export function VideoBubble({ src }: VideoBubbleProps) {
  // 空串 = 还没加载出来；null = 加载失败（退回原始地址）。
  const [playUrl, setPlayUrl] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false

    void loadVideo(src).then((url) => {
      if (cancelled) return
      // 拿不到 blob 就用原始地址 —— 至少还能播（走网络）。
      setPlayUrl(url ?? src)
    })

    // 同时让 worker 把这个视频存进本地缓存 ——
    // 下次打开这个会话就能秒开。
    cacheVideo(src)

    return () => {
      cancelled = true
    }
  }, [src])

  return (
    <video
      className="bubble-video"
      src={playUrl ?? src}
      controls
      preload="metadata"
      playsInline
      /*
        onError —— 加载失败（404 / 对象被删）时把这条从本地缓存里踢掉。
        跟图片一个道理：跨域资源在 Service Worker 里读不到状态码，
        一次 404 会被当成「成功」缓存下来，之后每次打开都播不出。
      */
      onError={() => evictImage(src)}
    />
  )
}
