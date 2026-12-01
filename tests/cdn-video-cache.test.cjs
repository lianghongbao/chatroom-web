/**
 * 视频本地缓存 —— 对着**真实的 OSS / CDN** 验一遍。
 *
 * 为什么单独一个脚本：
 * 本地那个测试服务器是「照着 OSS 造的」（带 CORS 头、支持 Range），
 * 但真实环境有几个细节只有真服务器才暴露得出来：
 *   - CDN 回的 `Access-Control-Allow-Origin` 是**配置里写死的那个 Origin**，
 *     不跟着请求的 Origin 走 —— 换个 Origin 就拉不到了；
 *   - CDN 有没有开 CORS 规则、开了没有，行为完全不一样。
 *
 * 所以这个脚本直接拿生产 CDN 上的对象来测。
 *
 * ## 为什么 Origin 必须是 localhost:5173
 *
 * CDN 的 CORS 规则里写死的就是这个 Origin。
 * Origin = 协议 + 主机 + 端口 —— 端口一换 Origin 就变了，
 * cors 模式就拉不到了。
 *
 * 所以这里用**请求拦截**在 5173 上伪造一个测试页：
 * 浏览器看到的 Origin 还是 http://localhost:5173，
 * 但内容是我们塞的。
 *
 * 用法：
 *   source tests/chromium-env.sh
 *   VIDEO_URL=https://.../xxx.mp4 node tests/cdn-video-cache.test.cjs
 */

const { chromium, check, finish } = require('./helpers.cjs')
const fs = require('fs')
const path = require('path')

const SW_PATH = path.join(__dirname, '..', 'public', 'sw.js')
// 必须用 5173 —— CDN 的 CORS 规则里写死的就是这个 Origin。
const PAGE_ORIGIN = 'http://localhost:5173'

// 要测的视频地址 —— 从环境变量拿。
const VIDEO_URL = process.env.VIDEO_URL || ''

const PAGE = `<!doctype html>
<html><body>
<video id="clip" preload="auto" muted></video>
<script>
navigator.serviceWorker.register('/sw.js')
navigator.serviceWorker.ready.then((reg) => {
  reg.active.postMessage({ type: 'owner', userId: 'u1' })
})
// 跟应用里一样：先 fetch 拿 blob，再喂给 <video>。
fetch(${JSON.stringify(VIDEO_URL)})
  .then((r) => r.blob())
  .then((b) => {
    window.__blobSize = b.size
    document.getElementById('clip').src = URL.createObjectURL(b)
  })
  .catch((e) => { window.__blobError = String(e) })
navigator.serviceWorker.ready.then((reg) => {
  reg.active.postMessage({ type: 'cache-video', url: ${JSON.stringify(VIDEO_URL)} })
})
</script>
</body></html>`

/** 缓存里现在有几条记录。 */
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
  if (!VIDEO_URL) {
    console.log('跳过：没给 VIDEO_URL')
    console.log('用法：VIDEO_URL=https://.../xxx.mp4 node tests/cdn-video-cache.test.cjs')
    process.exit(0)
  }

  const browser = await chromium.launch({
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  })
  const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 } })

  // 在 5173 上伪造测试页 —— Origin 保持 http://localhost:5173，
  // CDN 的 CORS 规则才认。
  await ctx.route(`${PAGE_ORIGIN}/cdn-video-cache-test.html`, (route) =>
    route.fulfill({ status: 200, contentType: 'text/html', body: PAGE }),
  )
  // sw.js 直接给真实的那个。
  await ctx.route(`${PAGE_ORIGIN}/sw.js`, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/javascript',
      body: fs.readFileSync(SW_PATH, 'utf8'),
    }),
  )

  const page = await ctx.newPage()
  await page.goto(`${PAGE_ORIGIN}/cdn-video-cache-test.html`, {
    waitUntil: 'domcontentloaded',
  })
  await page.waitForTimeout(1500)
  // 刷新一次 —— 让 worker 接管（第一次打开时它还没控制页面）。
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForTimeout(2500)

  const blob = await page.evaluate(() => ({
    size: window.__blobSize ?? -1,
    error: window.__blobError ?? null,
  }))
  check(
    '视频能从真实 CDN 拉到（blob 非空）',
    blob.size > 0,
    `size=${blob.size} error=${blob.error}`,
  )

  const videos = await cacheEntries(page, 'chatroom-video-')
  check(
    '视频进了本地缓存',
    videos.some((u) => u === VIDEO_URL),
    `${videos.length} 条：${videos.join(', ')}`,
  )

  // 断网重开 —— 视频只能来自本地缓存。
  await ctx.route(VIDEO_URL, (route) => route.abort())
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForTimeout(2500)
  const offline = await page.evaluate(() => ({
    size: window.__blobSize ?? -1,
    error: window.__blobError ?? null,
  }))
  check(
    '断网后视频仍能从本地缓存取到',
    offline.size > 0,
    `size=${offline.size} error=${offline.error}`,
  )

  await browser.close()

  finish()
}

main().catch((err) => {
  console.error('FAIL', err)
  process.exit(1)
})
