/**
 * 图片上传的「先出气泡、后台传」验收。
 *
 * 验的是**真实 UI**：注册 → 建会话 → 选一张图 → 气泡立刻出现 →
 * 传完自动变成 OSS 上的真图 → 消息落库。
 *
 * ## 怎么验「立刻出现」
 *
 * 关键是把 OSS 的直传**卡住** —— 在浏览器里拦住那个 POST，
 * 让它一直不返回。这时气泡应该已经在了（而且显示「上传中」），
 * 而不是像老流程那样界面上什么都没有。
 *
 * 拦住之后再放行，验证气泡自动换成真地址。
 *
 * 用法：source tests/chromium-env.sh && node tests/optimistic-upload.test.cjs
 */

const { chromium, check, finish, BASE, uiRegister } = require('./helpers.cjs')
const fs = require('fs')
const path = require('path')

/** 一张真的 PNG（1x1）。 */
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

/** 聊天对象 —— 单聊要两个人。 */
const PEER_USERNAME = process.env.PEER_USERNAME || 'memtest01'

async function main() {
  const browser = await chromium.launch({ args: ['--no-sandbox'] })
  const ctx = await browser.newContext()
  const page = await ctx.newPage()

  const username = `optup${Date.now().toString().slice(-6)}`
  const password = 'optup1234'
  await uiRegister(page, username, password)

  // --- 1. 建一个会话 ---
  const setup = await page.evaluate(async (peerUsername) => {
    const t = localStorage.getItem('chatroom.access_token')
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${t}` }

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

    return { conversationId, peerId }
  }, PEER_USERNAME)
  check('建好会话', !setup.error, setup.error ?? JSON.stringify(setup))
  if (setup.error) {
    await browser.close()
    finish()
    return
  }
  const conversationId = setup.conversationId

  // 进会话 —— 会话列表是进页面时拉��，建完得刷新一下。
  await page.goto(BASE, { waitUntil: 'domcontentloaded' })
  await page.waitForTimeout(2000)
  const conv = page.locator(`.conversation-item[data-id="${conversationId}"]`)
  const convCount = await conv.count()
  check('会话列表里有刚建的会话', convCount > 0, `${convCount} 个`)
  if (convCount === 0) {
    await browser.close()
    finish()
    return
  }
  await conv.first().click()
  await page.waitForTimeout(2000)

  // --- 2. 拦住 OSS 直传，让它卡住 ---
  //
  // 直传是发到 OSS 域名上的 POST —— 拦住它，
  // 上传就一直不返回，模拟弱网 / 大文件。
  let releaseUpload = null
  const uploadBlocked = new Promise((resolve) => {
    releaseUpload = resolve
  })
  await ctx.route('**/*', async (route) => {
    const req = route.request()
    // OSS 直传：POST + multipart/form-data + 目标在 OSS 域名上。
    if (req.method() === 'POST' && req.headers()['content-type']?.includes('multipart/form-data')) {
      await uploadBlocked
      return route.continue()
    }
    return route.continue()
  })

  // --- 3. 选一张图 ---
  const tmp = path.join('/tmp', `optup-${Date.now()}.png`)
  fs.writeFileSync(tmp, Buffer.from(PNG_BASE64, 'base64'))

  // 打开「+」号面板，里面才有图片 / 视频入口。
  await page.locator('.composer-icon-btn[title="更多"]').first().click()
  await page.waitForTimeout(600)
  await page.locator('.composer-attachment-item', { hasText: '图片' }).first().click()
  await page.waitForTimeout(400)
  await page.locator('input[type="file"]').first().setInputFiles(tmp)
  await page.waitForTimeout(2500)

  // --- 4. 气泡应该已经出现了 ---
  const bubble = await page.evaluate(() => {
    const el = document.querySelector('.bubble-image')
    if (!el) return { found: false }
    const status = document.querySelector('.message-status')
    return {
      found: true,
      src: el.getAttribute('src') || '',
      hasOverlay: !!document.querySelector('.bubble-media-uploading'),
      status: status ? status.innerText : '',
    }
  })
  check('图片气泡立刻出现了（不等上传完）', bubble.found, JSON.stringify(bubble))
  check(
    '气泡里是本地预览（blob 地址）',
    bubble.found && bubble.src.startsWith('blob:'),
    bubble.src || '(无)',
  )
  check('有「上传中」的遮罩', bubble.hasOverlay, JSON.stringify(bubble))
  check('状态写的是「上传中」', bubble.status.includes('上传中'), bubble.status || '(无)')

  // --- 5. 放行上传，验证自动换成真地址 ---
  releaseUpload()
  await page.waitForTimeout(6000)

  const after = await page.evaluate(() => {
    const el = document.querySelector('.bubble-image')
    const status = document.querySelector('.message-status')
    return {
      src: el ? el.getAttribute('src') || '' : '',
      hasOverlay: !!document.querySelector('.bubble-media-uploading'),
      status: status ? status.innerText : '',
    }
  })
  check('传完之后换成了 OSS 真地址', after.src.startsWith('https://'), after.src || '(无)')
  check('遮罩没了', !after.hasOverlay, JSON.stringify(after))

  // --- 6. 后端确实落库了 ---
  const stored = await page.evaluate(async (cid) => {
    const t = localStorage.getItem('chatroom.access_token')
    const r = await fetch(`/api/message/list?conversation_id=${cid}`, {
      headers: { Authorization: `Bearer ${t}` },
    })
    const d = await r.json()
    const msgs = d.messages || []
    return msgs.filter((m) => m.type === 2).map((m) => m.content)
  }, conversationId)
  check('后端存了一条图片消息', stored.length === 1, JSON.stringify(stored))
  check('后端存的是 OSS 地址（不是 blob）', (stored[0] || '').startsWith('https://'), stored[0] || '(无)')

  await browser.close()
  finish()
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
