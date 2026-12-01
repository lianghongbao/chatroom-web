/**
 * 视频消息气泡的验收脚本。
 *
 * 验的是**真实 UI**：注册 → 签凭证 → 直传 OSS → 建会话 → 发视频消息 →
 * 视频能播 → 走了本地缓存那条路。
 *
 * 跟 cdn-video-cache.test.cjs 的区别：
 * 那个验的是「SW 的缓存逻辑」，这个验的是「应用里真的用上了」。
 *
 * ## 为什么视频要走真的上传流程
 *
 * 后端校验聊天视频地址有三道关：host / 目录前缀 / 后缀，
 * 目录前缀是**调用方自己的** chat_video/<uid>/，
 * 而且对象必须真的存在于 OSS 上。
 *
 * 所以不能拿现成的视频地址来发 —— 那是别人的目录，会被拒。
 * 只能自己签凭证、直传、拿回 public_url 再发消息。
 *
 * ## 为什么用真的能播的视频
 *
 * 气泡里的 <video> 加载失败时会通知 worker 把这条从缓存里踢掉
 * （见 src/components/VideoBubble.tsx 的 onError）。
 *
 * 之前这里塞的是一个「后缀对、内容是乱字节」的假 mp4 ——
 * 浏览器解不了码，<video> 立刻报 error，缓存刚存进去就被踢掉了。
 * 于是断言「视频进了本地缓存桶」永远失败 —— 失败的不是缓存，
 * 是素材。
 *
 * 所以这里内嵌一个真的 VP8/WebM（973 字节，1 秒，64x64 纯色）。
 * 用 ffmpeg 生成的：10 帧 JPEG → libvpx → webm。
 *
 * 用法：source tests/chromium-env.sh && node tests/video-bubble.test.cjs
 */

const { chromium, check, finish, BASE, uiRegister } = require('./helpers.cjs')

// 聊天对象 —— 单聊要两个人，会员至少两个。
const PEER_USERNAME = process.env.PEER_USERNAME || 'memtest01'

/**
 * 一段真的能播的 WebM（VP8，1 秒，64x64）。
 *
 * 973 字节 —— 直接内嵌，免得验收脚本还依赖 ffmpeg。
 * 生成方式：10 帧 JPEG → libvpx → webm。
 */
const TINY_WEBM_BASE64 =
  'GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAOdEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZU' +
  'rmtTrIHWTbuMU6uEElTDZ1OsggEnTbuMU6uEHFO7a1OsggOH7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
  'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsCrXsYMPQkBNgIxM' +
  'YXZmNjEuMS4xMDBXQYxMYXZmNjEuMS4xMDBEiYhAj0AAAAAAABZUrmvMrgEAAAAAAABD14EBc8WI7Puf9ZvpkemcgQAitZyDdW5k' +
  'iIEAhoVWX1ZQOIOBASPjg4QF9eEA4JSwgUC6gUCagQJVsIhVt4ECVbiBAhJUw2f6c3OfY8CAZ8iZRaOHRU5DT0RFUkSHjExhdmY2' +
  'MS4xLjEwMHNz1WPAi2PFiOz7n/Wb6ZHpZ8igRaOHRU5DT0RFUkSHk0xhdmM2MS4zLjEwMCBsaWJ2cHhnyKFFo4hEVVJBVElPTkSH' +
  'kzAwOjAwOjAxLjAwMDAwMDAwMAAfQ7Z1QdvngQCjxIEAAICQAwCdASpAAEAAAEcIhYWIhYSIAgICdaoD+AIG6Eb9UFqQmAKYAP7+' +
  'InL/8Bf/gL/8Bf/+Av//WV/Mr+ZX+7sAo6uBAGQAUQIAARAQABgAGdZ/9AAs4T6T6lEA/uN3YpDkWOQE/zID3Vz3ZUgAo6uBAMgA' +
  'UQIAARAQABgAGdZ/9AAs4T6T6lEA/uN3YpDkWOQE/zID3Vz3ZUgAo6uBASwAUQIAARAQABgAGdZ/9AAs4T6T6lEA/uN3YpDkWOQE' +
  '/zID3Vz3ZUgAo6qBAZAAUQIAARAQABgAGdZ/9AAs4T6T6lEA/uN3YpDkWOQE/o3nfwHf5KCjq4EB9ABRAgABEBAAGAAZ1n/0ACzh' +
  'PpPqUQD+43dikORY5AT/MgPdXPdlSACjq4ECWABRAgABEBAAGAAZ1n/0ACzhPpPqUQD+43dikORY5AT/MgPdXPdlSACjq4ECvABR' +
  'AgABEBAAGAAZ1n/0ACzhPpPqUQD+5zDvKHIscgJ/mQHurnuypACjqoEDIABRAgABEBAAGAAZ1n/0ACzhPpPqUQD+43dikORY5AT+' +
  'jed/Ad/koKOqgQOEAFECAAEQEAAYABnWf/QALOE+k+pRAP7jdwciXwkp/1ZT3Vz3ZUgAHFO7a5G7j7OBALeK94EB8YIBpvCBAw=='

async function main() {
  const browser = await chromium.launch({
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  })
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } })
  const page = await ctx.newPage()

  const username = `videotest${Date.now().toString().slice(-6)}`
  await uiRegister(page, username, 'Passw0rd!')

  // 从页面里拿登录态 —— 后面调接口要用。
  const token = await page.evaluate(
    () => localStorage.getItem('chatroom.access_token') ?? localStorage.getItem('access_token'),
  )
  check('登录态拿到了', !!token, token ? 'ok' : '没拿到 token')
  if (!token) {
    await browser.close()
    finish()
    return
  }

  // 签凭证 → 直传 OSS → 拿回地址。后端会校验这是本次签发的对象。
  const uploaded = await page.evaluate(
    async ({ token, webmBase64 }) => {
      const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }

      const tokenRes = await fetch('/api/message/video/upload_token', {
        method: 'POST',
        headers,
        body: JSON.stringify({ ext: 'webm' }),
      })
      const form = await tokenRes.json()
      if (!tokenRes.ok) return { error: '签凭证失败：' + JSON.stringify(form) }

      // 字节从外面传进来 —— page.evaluate 里拿不到 Node 的 Buffer。
      const bin = atob(webmBase64)
      const bytes = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
      const file = new File([bytes], 'clip.webm', { type: 'video/webm' })

      const fd = new FormData()
      for (const [k, v] of Object.entries(form.fields || {})) fd.append(k, v)
      // file 域必须最后一个 —— OSS 按顺序解析表单。
      fd.append('file', file)

      const upRes = await fetch(form.host, { method: 'POST', body: fd })
      if (!upRes.ok) return { error: `上传失败 (${upRes.status})` }

      return { url: form.public_url, maxSize: form.max_size }
    },
    { token, webmBase64: TINY_WEBM_BASE64 },
  )
  check('视频直传 OSS 成功', !uploaded.error, uploaded.error ?? uploaded.url)
  if (uploaded.error) {
    await browser.close()
    finish()
    return
  }
  const VIDEO_URL = uploaded.url

  // 建会话 + 发视频消息。
  const setup = await page.evaluate(
    async ({ token, peerUsername, videoUrl }) => {
      const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }

      // 找另一个用户 —— 建单聊需要 member_ids。
      // 路由是 /api/user/lookup/username（两段，不然会被 /api/user/{id} 通配符吃掉）。
      const peerRes = await fetch(
        `/api/user/lookup/username?username=${encodeURIComponent(peerUsername)}`,
        { headers },
      )
      const peerJson = await peerRes.json()
      const peerId = peerJson?.id ?? peerJson?.user_id
      if (!peerId) return { error: '查用户失败：' + JSON.stringify(peerJson) }

      const convRes = await fetch('/api/conversation/create', {
        method: 'POST',
        headers,
        body: JSON.stringify({ type: 1, member_ids: [peerId], name: '' }),
      })
      const convJson = await convRes.json()
      const conversationId = convJson?.conversation?.id ?? convJson?.id
      if (!conversationId) return { error: '建会话失败：' + JSON.stringify(convJson) }

      const msgRes = await fetch('/api/message/send', {
        method: 'POST',
        headers,
        body: JSON.stringify({ conversation_id: conversationId, type: 4, content: videoUrl }),
      })
      const msgJson = await msgRes.json()
      if (!msgRes.ok) return { error: '发消息失败：' + JSON.stringify(msgJson) }

      return { conversationId, peerId }
    },
    { token, peerUsername: PEER_USERNAME, videoUrl: VIDEO_URL },
  )
  check('建会话并发视频消息', !setup.error, setup.error ?? JSON.stringify(setup))
  if (setup.error) {
    await browser.close()
    finish()
    return
  }

  // 回到聊天页，点进那个会话。
  await page.goto(BASE, { waitUntil: 'domcontentloaded' })
  await page.waitForTimeout(2000)
  const target = page.locator(`.conversation-item[data-id="${setup.conversationId}"]`)
  const targetCount = await target.count()
  check('会话列表里有刚建的会话', targetCount > 0, `${targetCount} 个`)
  if (targetCount > 0) {
    await target.first().click()
    await page.waitForTimeout(2500)
  }

  const count = await page.locator('.bubble-video').count()
  check('会话里有视频气泡', count > 0, `${count} 个`)

  if (count > 0) {
    const video = page.locator('.bubble-video').first()
    // 等视频把 metadata 读出来（readyState >= 1）。
    await page.waitForTimeout(2500)
    const state = await video.evaluate((el) => ({
      readyState: el.readyState,
      duration: el.duration,
      src: el.currentSrc || el.src,
    }))
    check(
      '视频加载出了 metadata（能播）',
      state.readyState >= 1,
      `readyState=${state.readyState} duration=${state.duration}`,
    )
    // src 应该是 blob: 地址 —— 说明走的是本地缓存那条路。
    check('视频走的是本地缓存（blob 地址）', state.src.startsWith('blob:'), state.src.slice(0, 60))
  }

  // 缓存桶里应该有这条视频。
  const cached = await page.evaluate(async () => {
    const out = []
    const all = []
    for (const name of await caches.keys()) {
      const n = (await (await caches.open(name)).keys()).length
      all.push(`${name}=${n}`)
      if (!name.startsWith('chatroom-video-')) continue
      const c = await caches.open(name)
      for (const req of await c.keys()) out.push(req.url)
    }
    return { video: out, all }
  })
  check(
    '视频进了本地缓存桶',
    cached.video.includes(VIDEO_URL),
    `所有桶 ${cached.all.join(', ')}｜视频桶 ${cached.video.length} 条：${cached.video.join(', ')}`,
  )

  // 断网重开 —— 视频只能来自本地缓存。
  await ctx.route(VIDEO_URL, (route) => route.abort())
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForTimeout(2000)
  const target2 = page.locator(`.conversation-item[data-id="${setup.conversationId}"]`)
  if ((await target2.count()) > 0) {
    await target2.first().click()
    await page.waitForTimeout(2500)
  }
  const offline = await page.evaluate(() => {
    const el = document.querySelector('.bubble-video')
    if (!el) return { found: false, readyState: -1, src: '' }
    return { found: true, readyState: el.readyState, src: el.currentSrc || el.src }
  })
  check(
    '断网后视频仍能从本地缓存播',
    offline.found && offline.readyState >= 1 && offline.src.startsWith('blob:'),
    `found=${offline.found} readyState=${offline.readyState} src=${offline.src.slice(0, 40)}`,
  )

  await browser.close()

  finish()
}

main().catch((err) => {
  console.error('FAIL', err)
  process.exit(1)
})
