/**
 * 聊天图片 / 视频本地缓存的验收脚本。
 *
 * 跑的是仓库里真实的 public/sw.js —— 改坏了这里能立刻发现。
 *
 * 验六件事：
 *   1. 跨域图片（OSS / CDN 那样的）会被存进本地缓存
 *   2. 断网重开，图片照样显示 —— 走的是本地缓存，不是网络
 *   3. 加载失败的图片会被踢出缓存 —— 否则一次 404 变成永久裂图
 *   4. 跨域视频会被存进本地缓存（单独的桶）
 *   5. 断网重开，视频照样拿得到 —— 走的是本地缓存
 *   6. 加载失败的视频会被踢出缓存
 *
 * 用法：source tests/chromium-env.sh && node tests/image-cache.test.cjs
 */

const { chromium, check, finish } = require('./helpers.cjs')
const http = require('http')
const fs = require('fs')
const path = require('path')

const SW_PATH = path.join(__dirname, '..', 'public', 'sw.js')
const PAGE_PORT = 8891
const IMAGE_PORT = 8892
// 视频端口 —— 跟图片端口分开，这样视频请求的 destination 一定是 'video'。
// 同一个端口上图片和视频混着，服务端要按 Accept 头分派，麻烦。
const VIDEO_PORT = 8893

// 1x1 的 png。
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

// 一个最小的 mp4 —— 只有 ftyp + 一段 mdat。
//
// 目的是让 <video> 真的能发起请求（而不是因为格式不对直接报错），
// 至于能不能真的播，本脚本不较真。
const MP4 = Buffer.from(
  'AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMAAtHjBLAQAAAAAAQABAAAEEE' +
    'AAAAAAAAAAAAAAAAAAAAAAA',
  'base64',
)

// 测试页：一个跨域图片 + 一个加载失败的跨域图片 + 一个跨域视频 + 一个失败的视频。
//
// 加载失败时通知 worker 删掉这条 —— 跟应用里 MessageBubble 的 onError 一样
//（src/utils/imageCache.ts 的 evictImage）。
//
// 视频走应用里的那条路：先 fetch 拿 blob，再喂给 <video>。
// 不能直接给 <video> 一个 src —— Chromium 的媒体加载器会绕过
// Service Worker 直接发 Range 请求到网络层，本地缓存对视频就不生效了。
// 详见 src/utils/videoCache.ts 的注释。
const PAGE = `<!doctype html>
<html><body>
<img id="pic" src="http://127.0.0.1:${IMAGE_PORT}/photo.png">
<img id="broken" src="http://127.0.0.1:${IMAGE_PORT}/missing.png">
<video id="clip" preload="auto" muted></video>
<video id="brokenClip" src="http://127.0.0.1:${VIDEO_PORT}/missing.mp4" preload="auto" muted></video>
<script>
navigator.serviceWorker.register('/sw.js')
// 告诉 worker 现在是谁登录的 —— 没有 owner 它不缓存任何东西。
navigator.serviceWorker.ready.then((reg) => {
  reg.active.postMessage({ type: 'owner', userId: 'u1' })
})
fetch('http://127.0.0.1:${VIDEO_PORT}/clip.mp4')
  .then((r) => r.blob())
  .then((b) => {
    document.getElementById('clip').src = URL.createObjectURL(b)
  })
  .catch(() => {})
// 同时让 worker 把这个视频缓存下来 —— 下次打开这个会话就能秒开。
navigator.serviceWorker.ready.then((reg) => {
  reg.active.postMessage({
    type: 'cache-video',
    url: 'http://127.0.0.1:${VIDEO_PORT}/clip.mp4',
  })
})
for (const id of ['broken', 'brokenClip']) {
  document.getElementById(id).addEventListener('error', (e) => {
    navigator.serviceWorker.ready.then((reg) => {
      reg.active.postMessage({ type: 'evict', url: e.target.src })
    })
  })
}
</script>
</body></html>`

/** 起两个端口 —— 不同端口就是不同源，图片才是「跨域」的。 */
function startServers() {
  const pageServer = http.createServer((req, res) => {
    if (req.url.startsWith('/sw.js')) {
      res.writeHead(200, {
        'Content-Type': 'application/javascript',
        'Cache-Control': 'no-cache',
      })
      return res.end(fs.readFileSync(SW_PATH))
    }
    res.writeHead(200, { 'Content-Type': 'text/html' })
    res.end(PAGE)
  })

  const imageServer = http.createServer((req, res) => {
    // 不带 CORS 头 —— 跟 OSS / CDN 一样，浏览器只能拿到 opaque 响应。
    if (req.url.startsWith('/missing')) {
      res.writeHead(404, { 'Content-Type': 'text/plain' })
      return res.end('not found')
    }
    res.writeHead(200, {
      'Content-Type': 'image/png',
      'Content-Length': PNG.length,
    })
    res.end(PNG)
  })

  // 视频单独一个端口。跟 OSS / CDN 一样支持 Range 分片。
  const videoServer = http.createServer((req, res) => {
    if (req.url.startsWith('/missing')) {
      res.writeHead(404, { 'Content-Type': 'text/plain' })
      return res.end('not found')
    }
    // 带 CORS 头 —— 跟开了 CORS 规则的 OSS bucket 一样。
    // 没有这个头，cors 模式拉不到，no-cors 拿到的 opaque 响应读不到 body。
    const cors = { 'Access-Control-Allow-Origin': '*' }

    const range = req.headers.range
    if (range) {
      const m = /bytes=(\d*)-(\d*)/.exec(range)
      const start = m && m[1] ? parseInt(m[1], 10) : 0
      const end = m && m[2] ? parseInt(m[2], 10) : MP4.length - 1
      const chunk = MP4.subarray(start, Math.min(end + 1, MP4.length))
      res.writeHead(206, {
        'Content-Type': 'video/mp4',
        'Content-Length': chunk.length,
        'Content-Range': `bytes ${start}-${end}/${MP4.length}`,
        'Accept-Ranges': 'bytes',
        ...cors,
      })
      return res.end(chunk)
    }
    res.writeHead(200, {
      'Content-Type': 'video/mp4',
      'Content-Length': MP4.length,
      'Accept-Ranges': 'bytes',
      ...cors,
    })
    res.end(MP4)
  })

  return Promise.all([
    new Promise((r) => pageServer.listen(PAGE_PORT, '127.0.0.1', r)),
    new Promise((r) => imageServer.listen(IMAGE_PORT, '127.0.0.1', r)),
    new Promise((r) => videoServer.listen(VIDEO_PORT, '127.0.0.1', r)),
  ])
}

/** 缓存里现在有几条记录。prefix 用来区分图片桶和视频桶。 */
function cacheEntries(page, prefix) {
  return page.evaluate(async (p) => {
    const names = await caches.keys()
    const urls = []
    for (const name of names) {
      if (!name.startsWith(p)) continue
      const cache = await caches.open(name)
      for (const req of await cache.keys()) urls.push(req.url)
    }
    return urls
  }, prefix)
}

async function main() {
  await startServers()

  const browser = await chromium.launch({
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  })
  const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 } })
  const page = await ctx.newPage()

  // 第一次打开：worker 注册 + 接管。
  await page.goto(`http://127.0.0.1:${PAGE_PORT}/`, { waitUntil: 'domcontentloaded' })
  await page.waitForTimeout(1200)

  // 第二次打开：worker 已经在管事，图片请求会经过 fetch 事件。
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForTimeout(1500)

  const shown = await page.evaluate(() => {
    const pic = document.getElementById('pic')
    return {
      natural: pic.naturalWidth,
      controlled: !!navigator.serviceWorker.controller,
    }
  })
  check('图片正常显示', shown.natural > 0, `naturalWidth=${shown.natural}`)
  check('Service Worker 已接管页面', shown.controlled)

  const entries = await cacheEntries(page, 'chatroom-img-')
  check(
    '跨域图片进了本地缓存',
    entries.some((u) => u.includes('/photo.png')),
    `${entries.length} 条：${entries.join(', ')}`,
  )

  const videos = await cacheEntries(page, 'chatroom-video-')
  check(
    '跨域视频进了本地缓存（单独的桶）',
    videos.some((u) => u.includes('/clip.mp4')),
    `${videos.length} 条：${videos.join(', ')}`,
  )

  // 断网重开 —— 图片只能来自本地缓存。
  await ctx.route(`**/photo.png`, (route) => route.abort())
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForTimeout(1500)
  const offline = await page.evaluate(() => {
    const pic = document.getElementById('pic')
    return pic.naturalWidth
  })
  check('断网后图片照样显示（走本地缓存）', offline > 0, `naturalWidth=${offline}`)
  await ctx.unroute(`**/photo.png`)

  // 断网重开 —— 视频也要能从本地缓存拿到。
  //
  // 应用里视频是 fetch 拿 blob 再喂给 <video>，这里照做：
  // fetch 命中缓存就说明本地有这份视频。
  await ctx.route(`**/clip.mp4`, (route) => route.abort())
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForTimeout(1500)
  const offlineVideo = await page.evaluate(async () => {
    try {
      const res = await fetch('http://127.0.0.1:8893/clip.mp4')
      const blob = await res.blob()
      return { size: blob.size, type: res.type }
    } catch (e) {
      return { size: -1, error: String(e) }
    }
  })
  check(
    '断网后视频仍能从本地缓存取到',
    offlineVideo.size > 0,
    JSON.stringify(offlineVideo),
  )
  await ctx.unroute(`**/clip.mp4`)

  // 404 的图不能留在缓存里 —— 不然后面每次都是裂图。
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForTimeout(1500)
  const afterBroken = await cacheEntries(page, 'chatroom-img-')
  check(
    '加载失败的图片被踢出缓存',
    !afterBroken.some((u) => u.includes('/missing.png')),
    afterBroken.join(', '),
  )

  const afterBrokenVideo = await cacheEntries(page, 'chatroom-video-')
  check(
    '加载失败的视频被踢出缓存',
    !afterBrokenVideo.some((u) => u.includes('/missing.mp4')),
    afterBrokenVideo.join(', '),
  )

  await browser.close()

  finish()
}

main().catch((err) => {
  console.error('FAIL', err)
  process.exit(1)
})
