/**
 * 视频消息气泡里的 <video>。
 *
 * 不直接写 `<video src={url}>` —— Chromium 的媒体加载器会**绕过 Service Worker**
 * 直接发 `Range: bytes=0-` 请求到网络层，本地缓存对视频完全不生效。
 *
 * 所以这里先 `fetch(url)`（一定经过 SW，命中缓存就用本地那份），
 * 拿到 blob 再用 object URL 喂给 <video>。代价是整个视频要先下完才能播。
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

  /*
    还在上传 —— src 是本地 blob 地址。

    这时候不能走 fetch 那条路：blob: 不是 http(s) 地址，
    fetch 它会失败，而且也不该进缓存（还没传到 OSS 上）。
    直接把 blob 地址交给 <video> 播。
  */
  const isLocal = src.startsWith('blob:')

  useEffect(() => {
    if (isLocal) {
      setPlayUrl(src)
      return
    }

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
  }, [src, isLocal])

  return (
    <video
      className="bubble-video"
      src={playUrl ?? src}
      controls
      preload="metadata"
      playsInline
      /*
        onError —— 加载失败时把这条从本地缓存里踢掉。跨域资源在 Service Worker 里
        读不到状态码，一次 404 会被当成「成功」缓存下来，之后每次打开都播不出。

        blob 地址是本地的，不会 404 —— 别去动缓存。
      */
      onError={() => {
        if (!isLocal) evictImage(src)
      }}
    />
  )
}
