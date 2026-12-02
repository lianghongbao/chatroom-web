/**
 * 复现「看了视频但资料页不显示缓存数量」。
 *
 * 视频本身是能进缓存的（见 video-bubble.test.cjs），
 * 所以要验的是**计数和显示**这一侧：
 *   - 缓存桶里确实有 N 条视频
 *   - 资料页的「清理缓存」那一行显示的数字跟桶里的一致
 *   - 看视频之后，不用重进资料页，数字就更新（不然用户会觉得「没反应」）
 *
 * 用法：source tests/chromium-env.sh && node tests/cache-count.test.cjs
 */

const { chromium, check, finish, BASE, uiRegister, uiUserId } = require('./helpers.cjs')

/** 统计页面里所有缓存桶的条数。 */
async function readCaches(page) {
  return page.evaluate(async () => {
    const all = {}
    for (const name of await caches.keys()) {
      all[name] = (await (await caches.open(name)).keys()).length
    }
    return all
  })
}

/** 读资料页「清理缓存」那一行上的文字。只算**可见**的。 */
async function readCacheRow(page) {
  const row = page.locator('.profile-setting', { hasText: '清理缓存' })
  const count = await row.count()
  if (count === 0) return { exists: false, text: '' }
  const first = row.first()
  if (!(await first.isVisible())) return { exists: false, text: '' }
  return { exists: true, text: await first.innerText() }
}

async function main() {
  const browser = await chromium.launch({ args: ['--no-sandbox'] })
  const ctx = await browser.newContext()
  const page = await ctx.newPage()

  const username = `cachetest${Date.now().toString().slice(-6)}`
  const password = 'cache1234'
  await uiRegister(page, username, password)
  const uid = await uiUserId(page)
  check('拿到 uid', !!uid, String(uid))

  // 往当前用户的视频桶里塞两条 —— 模拟「已经看过两个视频」。
  const seeded = await page.evaluate(async (uid) => {
    const name = `chatroom-video-v1-${uid}`
    const cache = await caches.open(name)
    for (const u of ['https://example.com/a.webm', 'https://example.com/b.webm']) {
      await cache.put(u, new Response('fake', { headers: { 'Content-Type': 'video/webm' } }))
    }
    return (await cache.keys()).length
  }, uid)
  check('往视频桶里塞了 2 条', seeded === 2, `实际 ${seeded}`)

  // 打开资料页 —— 资料页是个 tab，不是路由，要点导航上的「我的」。
  await page.goto(BASE, { waitUntil: 'domcontentloaded' })
  await page.waitForTimeout(1200)
  await page.locator('.nav-btn[title="我的"]').first().click()
  await page.waitForTimeout(1500)

  const row = await readCacheRow(page)
  check('资料页显示了「清理缓存」这一行', row.exists, row.text || '没有这一行')
  check('这一行上的视频数是 2', /2\s*视频/.test(row.text), row.text || '没有这一行')

  // 现在再让 worker 存一条**真视频** —— 数字应该自己更新，不用重进资料页。
  //
  // 走 worker 的 cache-video 消息，不是直接 cache.put：
  // 直接写缓存绕过了 worker，不会触发「缓存变了」的通知。
  // 真实场景里是 VideoBubble 调 cacheVideo()，走的正是这条消息。
  const realUrl = process.env.VIDEO_URL || ''
  if (!realUrl) {
    console.log('没有 VIDEO_URL，跳过「自动更新」这一步')
  } else {
    await page.evaluate(async (url) => {
      const reg = await navigator.serviceWorker.ready
      reg.active.postMessage({ type: 'cache-video', url })
    }, realUrl)

    await page.waitForTimeout(4000)
    const row2 = await readCacheRow(page)
    check('缓存变化后数字自动更新成 3', /3\s*视频/.test(row2.text), row2.text || '没有这一行')
  }

  // 点清理 —— 数字归零，这一行应该消失。
  await page.locator('.profile-setting', { hasText: '清理缓存' }).first().click()
  await page.waitForTimeout(1500)
  const row3 = await readCacheRow(page)
  check('清理后这一行消失了', !row3.exists, row3.exists ? `还在：${row3.text}` : '已消失')

  const after = await readCaches(page)
  check('视频桶被清空了', !Object.keys(after).some((k) => k.startsWith('chatroom-video-') && after[k] > 0), JSON.stringify(after))

  await browser.close()
  finish()
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
