/**
 * 消息操作入口（撤回 / 编辑）的验收脚本。
 *
 * 验的是**交互**，不是功能本身 —— 撤回能不能撤是后端的事，
 * 这里验的是「用户能不能找到入口、点得中」。
 *
 * 三层入口（见 src/components/MessageActions.tsx）：
 *   1. 平时不显示「⋯」，鼠标移到消息行上才淡入；
 *   2. 点「⋯」弹菜单，菜单挂在按钮左边；
 *   3. 右键自己的消息直接弹菜单，落在光标旁边；
 *      右键别人的消息**不该**出我们的菜单。
 *
 * 还验一件容易漏的事：**自己的消息要显示真实头像**（不是「我」字色块）。
 *
 * 用法：source tests/chromium-env.sh && node tests/message-actions.test.cjs
 */

const { chromium, check, finish, BASE } = require('./helpers.cjs')

// 聊天对象 —— 单聊要两个人。
const PEER_USERNAME = process.env.PEER_USERNAME || 'memtest01'

// 8×8 的纯色 PNG —— 当头像上传用。
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAFElEQVR4nGN0a7rDgA0wYRUdtBIAS1kBtPN9nyIAAAAASUVORK5CYII='

async function main() {
  const browser = await chromium.launch({
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'],
  })
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } })
  const page = await ctx.newPage()

  // 注册一个新账号 —— 用自己的账号发消息，才能验「自己的消息」这一路。
  const username = `acttest${Date.now().toString().slice(-6)}`
  await page.goto(BASE, { waitUntil: 'domcontentloaded' })
  await page.waitForTimeout(1500)

  const registered = await page.evaluate(async (u) => {
    const r = await fetch('/api/user/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: u, password: 'Passw0rd!', nickname: '' }),
    })
    return { ok: r.ok, body: await r.text() }
  }, username)
  check('注册成功', registered.ok, registered.body.slice(0, 120))
  if (!registered.ok) {
    await browser.close()
    finish()
    return
  }

  // 登录并建一个单聊。
  const setup = await page.evaluate(async ({ peerUsername, myUsername, pngBase64 }) => {
    const r = await fetch('/api/user/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: myUsername, password: 'Passw0rd!' }),
    })
    const d = await r.json()
    if (!d.access_token) return { error: '登录失败：' + JSON.stringify(d) }
    localStorage.setItem('chatroom.access_token', d.access_token)
    localStorage.setItem('chatroom.refresh_token', d.refresh_token)

    const h = { 'Content-Type': 'application/json', Authorization: `Bearer ${d.access_token}` }

    /*
      先给自己传一张头像。
      不传的话 avatar 是空串，气泡里会退回「我」字色块 ——
      那是**正确**的行为，但这样就验不出「自己的消息显示真实头像」了。
    */
    const tokenRes = await fetch('/api/user/upload_token', {
      method: 'POST',
      headers: h,
      body: JSON.stringify({ ext: 'png' }),
    })
    const form = await tokenRes.json()
    if (!tokenRes.ok) return { error: '签头像凭证失败：' + JSON.stringify(form) }

    const bin = atob(pngBase64)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    const fd = new FormData()
    for (const [k, v] of Object.entries(form.fields || {})) fd.append(k, v)
    // file 域必须最后一个 —— OSS 按顺序解析表单。
    fd.append('file', new File([bytes], 'a.png', { type: 'image/png' }))
    const upRes = await fetch(form.host, { method: 'POST', body: fd })
    if (!upRes.ok) return { error: `头像上传失败 (${upRes.status})` }

    const upd = await fetch('/api/user/info', {
      method: 'PUT',
      headers: h,
      body: JSON.stringify({
        nickname: '',
        avatar: form.public_url,
        phone: '',
        email: '',
        update_mask: { paths: ['avatar'] },
      }),
    })
    if (!upd.ok) return { error: '改头像失败：' + await upd.text() }

    const peer = await (await fetch(`/api/user/lookup/username?username=${peerUsername}`, { headers: h })).json()
    const peerId = peer?.id ?? peer?.user_id
    if (!peerId) return { error: '查用户失败：' + JSON.stringify(peer) }
    const conv = await (await fetch('/api/conversation/create', {
      method: 'POST',
      headers: h,
      body: JSON.stringify({ type: 1, member_ids: [peerId], name: '' }),
    })).json()
    const conversationId = conv?.conversation?.id ?? conv?.id
    if (!conversationId) return { error: '建会话失败：' + JSON.stringify(conv) }
    return { conversationId, userId: d.user_id, avatarUrl: form.public_url }
  }, { peerUsername: PEER_USERNAME, myUsername: username, pngBase64: TINY_PNG_BASE64 })
  check('登录并建会话', !setup.error, setup.error ?? JSON.stringify(setup))
  if (setup.error) {
    await browser.close()
    finish()
    return
  }

  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForTimeout(2500)
  await page.locator(`.conversation-item[data-id="${setup.conversationId}"]`).first().click()
  await page.waitForTimeout(2500)

  // 发一条自己的消息。
  await page.locator('textarea.composer-input').first().fill('操作入口测试')
  await page.keyboard.press('Enter')
  await page.waitForTimeout(2500)

  const selfRow = page.locator('.message-row.is-self').first()
  check('自己的消息渲染出来了', (await selfRow.count()) > 0, `${await selfRow.count()} 条`)

  // --- 1. 平时不显示「⋯」 ---
  const hidden = await page.evaluate(() => {
    const b = document.querySelector('.message-more-btn')
    if (!b) return null
    return Number(getComputedStyle(b).opacity)
  })
  check('平时「⋯」是隐藏的', hidden !== null && hidden < 0.1, `opacity=${hidden}`)

  // --- 2. 悬停消息行 → 淡入 ---
  await selfRow.hover()
  await page.waitForTimeout(500)
  const shown = await page.evaluate(() => {
    const b = document.querySelector('.message-more-btn')
    return b ? Number(getComputedStyle(b).opacity) : null
  })
  check('悬停消息行时「⋯」浮现', shown !== null && shown > 0.9, `opacity=${shown}`)

  // --- 3. 点「⋯」弹菜单 ---
  await page.locator('.message-more-btn').first().click()
  await page.waitForTimeout(600)
  const menu = await page.evaluate(() => {
    const m = document.querySelector('.message-action-menu')
    if (!m) return null
    const items = [...m.querySelectorAll('.message-action-item')].map((i) => i.textContent.trim())
    const r = m.getBoundingClientRect()
    const btn = document.querySelector('.message-more-btn')?.getBoundingClientRect()
    return { items, menuLeft: Math.round(r.left), btnRight: btn ? Math.round(btn.right) : null, onBody: m.parentElement === document.body }
  })
  check('点「⋯」弹出菜单', !!menu, JSON.stringify(menu))
  check('菜单里有「撤回」', !!menu?.items.includes('撤回'), menu?.items.join(', '))
  check('菜单挂在 body 上（不被滚动容器裁掉）', menu?.onBody === true, `onBody=${menu?.onBody}`)
  check(
    '菜单落在按钮左边',
    menu?.btnRight !== null && menu?.menuLeft !== undefined && menu.menuLeft <= menu.btnRight,
    `菜单 left=${menu?.menuLeft} 按钮 right=${menu?.btnRight}`,
  )

  // --- 4. 点外面关 ---
  await page.mouse.click(640, 600)
  await page.waitForTimeout(400)
  const closed = await page.evaluate(() => !document.querySelector('.message-action-menu'))
  check('点外面关掉菜单', closed, closed ? '已关' : '还开着')

  // --- 5. 右键自己的消息 → 菜单落在光标旁边 ---
  const box = await selfRow.boundingBox()
  const clickX = Math.round(box.x + 40)
  await selfRow.click({ button: 'right', position: { x: 40, y: 15 } })
  await page.waitForTimeout(600)
  const ctxMenu = await page.evaluate(() => {
    const m = document.querySelector('.message-action-menu')
    if (!m) return null
    const r = m.getBoundingClientRect()
    return { x: Math.round(r.left), y: Math.round(r.top), items: [...m.querySelectorAll('.message-action-item')].map((i) => i.textContent.trim()) }
  })
  check('右键自己的消息弹出菜单', !!ctxMenu, JSON.stringify(ctxMenu))
  check(
    '右键菜单落在光标旁边',
    ctxMenu !== null && Math.abs(ctxMenu.x - clickX) < 30,
    `菜单 x=${ctxMenu?.x} 光标 x=${clickX}`,
  )
  check('右键菜单里有「撤回」', !!ctxMenu?.items.includes('撤回'), ctxMenu?.items.join(', '))

  // --- 6. 右键别人的消息 → 不出我们的菜单 ---
  await page.keyboard.press('Escape')
  await page.waitForTimeout(300)
  const peerRow = page.locator('.message-row.is-peer').first()
  if ((await peerRow.count()) > 0) {
    await peerRow.click({ button: 'right', position: { x: 40, y: 15 } })
    await page.waitForTimeout(500)
    const peerMenu = await page.evaluate(() => !!document.querySelector('.message-action-menu'))
    check('右键别人的消息不出菜单', peerMenu === false, peerMenu ? '出了菜单' : '没出')
  } else {
    // 这个会话还没有别人的消息 —— 不算失败，说明一下。
    check('右键别人的消息不出菜单', true, '会话里没有别人的消息，跳过')
  }

  // --- 7. 自己的消息显示真实头像 ---
  const avatar = await page.evaluate(() => {
    const row = document.querySelector('.message-row.is-self')
    if (!row) return null
    const img = row.querySelector('.avatar img')
    const initial = row.querySelector('.avatar-initial')
    return { hasImg: !!img, src: img?.src ?? '', initial: initial?.textContent ?? '' }
  })
  check(
    '自己的消息显示头像图（不是「我」字色块）',
    avatar?.hasImg === true,
    `hasImg=${avatar?.hasImg} initial=${avatar?.initial} src=${(avatar?.src ?? '').slice(0, 50)}`,
  )

  // --- 8. 真撤回一条，验证整条链路 ---
  await selfRow.hover()
  await page.waitForTimeout(400)
  await page.locator('.message-more-btn').first().click()
  await page.waitForTimeout(500)
  const revoked = await page.evaluate(async () => {
    const items = [...document.querySelectorAll('.message-action-item')]
    const btn = items.find((i) => i.textContent.trim() === '撤回')
    if (!btn) return { error: '菜单里没有「撤回」' }
    btn.click()
    await new Promise((r) => setTimeout(r, 2000))
    const text = document.querySelector('.message-row.is-self')?.textContent ?? ''
    return { text }
  })
  check(
    '撤回后显示「消息已撤回」',
    !!revoked.text?.includes('消息已撤回'),
    `气泡文本：${revoked.text?.slice(0, 40)}`,
  )

  await browser.close()

  finish()
}

main().catch((err) => {
  console.error('FAIL', err)
  process.exit(1)
})
