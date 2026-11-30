/**
 * 验收脚本的公共部分。
 *
 * 五个测试脚本原本各自抄了一份 BASE / results / check() / uiRegister() ——
 * 逐字相同，改一处要改五处。现在共用这个模块。
 */

const { chromium } = require('/home/lhb/.npm-global/lib/node_modules/playwright')

/** 被测站点。开发期 vite 跑在 5173。 */
const BASE = 'http://127.0.0.1:5173'

/** 断言结果累加器。 */
const results = []
let failures = 0

/**
 * 记一条断言结果。
 *
 * name 是断言名，ok 是是否通过，detail 是失败时补充的细节。
 */
function check(name, ok, detail) {
  results.push({ name, ok, detail })
  if (!ok) failures++
  console.log(`${ok ? '  ✓' : '  ✗'} ${name}${detail ? ` — ${detail}` : ''}`)
}

/**
 * 记一条失败 —— 用于脚本自身崩了这种没法断言的情况。
 *
 * 跟 check(name, false, detail) 的区别是：这条不算进断言总数，
 * 只让退出码非 0。
 */
function fail(detail) {
  failures++
  console.log(`  ✗ ${detail || '脚本异常'}`)
}

/**
 * 在页面里注册并登录（走真实 UI 流程，不直接打接口）。
 *
 * 走 UI 是有意的 —— 验收脚本要验的是用户实际点出来的那条路，
 * 绕开前端直接调后端的话，前端自己坏了都验不出来。
 */
async function uiRegister(page, username, password) {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' })
  await page.waitForTimeout(700)
  await page.locator('.auth-switch button').click() // 切到注册
  await page.waitForTimeout(300)
  await page.locator('.auth-form input[type="text"]').first().fill(username)
  // 注册表单有两个密码框：密码 + 确认密码。两个都要填 ——
  // 只填第一个会报「两次输入的密码不一致」。
  const passwords = page.locator('.auth-form input[type="password"]')
  await passwords.nth(0).fill(password)
  await passwords.nth(1).fill(password)
  await page.locator('.auth-form button[type="submit"]').click()
  await page.waitForTimeout(2200)
}

/**
 * 从页面上读当前登录用户的 uid。
 *
 * 用户资料只在内存里（见 stores/auth.ts），localStorage 只存 token ——
 * 所以拿 token 去问后端要 uid。
 */
async function uiUserId(page) {
  return page.evaluate(async () => {
    const t = localStorage.getItem('chatroom.access_token') || localStorage.getItem('access_token')
    if (!t) return null
    const r = await fetch('/api/user/info', { headers: { Authorization: `Bearer ${t}` } })
    if (!r.ok) return null
    const d = await r.json()
    return d.id || d.user_id || null
  })
}

/**
 * 打印汇总并按结果退出。
 *
 * 有失败项时进程退出码为 1，CI 靠这个判断成败。
 */
function finish() {
  console.log('\n==================================================')
  console.log(`通过 ${results.length - failures} / ${results.length}`)
  if (failures) {
    console.log('\n失败项：')
    for (const r of results.filter((x) => !x.ok)) {
      console.log(`  ✗ ${r.name} — ${r.detail || ''}`)
    }
  }
  process.exit(failures ? 1 : 0)
}

module.exports = { chromium, BASE, results, check, fail, uiRegister, uiUserId, finish }
