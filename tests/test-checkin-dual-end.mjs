// 签到离线回归：PC 端领取（riskContext 门禁）、Web 端只读、Cookie 域隔离、错误门禁与结果聚合。
// 所有 Cookie/token 均为合成值，fetch 全部 mock，不访问真实账号接口。
import { DuMatePlugin, _internal } from "../index.mjs"

const hooks = await DuMatePlugin({})
const realFetch = globalThis.fetch
const ok = (n) => console.log(`  PASS ${n}`)
const fail = (n, e) => { console.error(`  FAIL ${n}:`, e?.message ?? e); process.exitCode = 1 }
const assert = (condition, message) => { if (!condition) throw new Error(message) }

const webCookies = [
  { name: "BDUSS", value: "synthetic-web-bduss", domain: ".baidu.com" },
  { name: "web-only", value: "synthetic-web-only", domain: ".dumate.baidu.com" },
]
const pcCookies = [
  { name: "bce-sessionid", value: "synthetic-pc-session", domain: ".bce.baidu.com" },
  { name: "bce-user-info", value: "synthetic-pc-csrf", domain: ".bce.baidu.com" },
  { name: "pc-only", value: "synthetic-pc-only", domain: ".console.bce.baidu.com" },
]
// 接口在 hasIssued=false 时也照样返回的两句活动文案：静态文案，不是账号状态。
const WEB_COPY = { issuedToast: "今日已领取 200 积分，前往 PC 端可再领取 300 积分", entranceText: "每日签到双端领 500 积分" }
const seat = (cookies) => ({ type: "oauth", cookies, source: "manual" })
const getAuth = (cookies) => async () => seat(cookies)
const json = (payload, status = 200) => new Response(JSON.stringify(payload), {
  status,
  headers: { "Content-Type": "application/json" },
})
const info = (result) => json({ code: 0, success: true, result })
const state = (hasIssued, totalPoints, extra = {}) => ({ hasIssued, totalPoints, totalTimes: 7, ...extra })
const postOk = () => json({ code: 0, success: true, result: true })
const html = (body) => new Response(body, { status: 200, headers: { "Content-Type": "text/html" } })

async function withMock(routes, fn) {
  const calls = []
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url)
    const end = url.hostname === "dumate.baidu.com" ? "web" : url.hostname === "console.bce.baidu.com" ? "pc" : "other"
    const method = String(init.method ?? "GET").toUpperCase()
    const key = `${end}.${method}`
    const queue = routes[key] ?? []
    if (!queue.length) throw new Error(`unexpected ${key} ${url.pathname}`)
    const item = queue.shift()
    calls.push({ end, method, url, headers: new Headers(init.headers ?? {}), init })
    if (item instanceof Error) throw item
    if (typeof item === "function") return item(url, init)
    return item
  }
  try {
    return await fn(calls)
  } finally {
    globalThis.fetch = realFetch
  }
}

const count = (calls, end, method) => calls.filter((c) => c.end === end && c.method === method).length
const cookieOf = (call) => call.headers.get("cookie") ?? ""
const test = async (name, fn) => {
  try {
    await fn()
    ok(name)
  } catch (e) {
    fail(name, e)
  }
}

console.log("[D1] 双端均未领：PC 端 GET→POST→GET 一次领满，Web 端只读复核已签、不 POST")
await test("双端未领", async () => {
  await withMock({
    "pc.GET": [info(state(false, "1000")), info(state(true, "1500"))],
    "pc.POST": [postOk()],
    "web.GET": [info(state(true, "1500", WEB_COPY))],
  }, async (calls) => {
    const r = await hooks.auth.checkin(getAuth([...webCookies, ...pcCookies]))
    assert(r.outcome === "claimed", `outcome=${r.outcome}`)
    assert(r.credit === 500, `credit=${r.credit}`)
    assert(count(calls, "pc", "POST") === 1, "PC 端应 POST 一次")
    assert(count(calls, "pc", "GET") === 2 && count(calls, "web", "GET") === 1, "PC 两次 GET、Web 一次 GET")
    assert(count(calls, "web", "POST") === 0, "Web 端只读，不应 POST")
    assert(calls[0].end === "pc", "PC 端应先执行（一次领满后再读 Web 状态）")
    assert(r.until === _internal.beijingDayTurn(), `until=${r.until}`)
    assert(r.message.includes("Web 端") && r.message.includes("PC 端"), r.message)
  })
})

console.log("[D2] Web 已领 200、PC 未领：PC 端补领 300")
await test("Web已领200补PC300", async () => {
  await withMock({
    "pc.GET": [info(state(false, "1200")), info(state(true, "1500"))],
    "pc.POST": [postOk()],
    "web.GET": [info(state(true, "1200", WEB_COPY))],
  }, async (calls) => {
    const r = await hooks.auth.checkin(getAuth([...webCookies, ...pcCookies]))
    assert(r.outcome === "claimed", `outcome=${r.outcome}`)
    assert(r.credit === 300, `credit=${r.credit}`)
    assert(count(calls, "pc", "POST") === 1, "PC 应补领一次")
    assert(count(calls, "web", "POST") === 0, "Web 已领时不应 POST")
  })
})

console.log("[D3] PC 已领：不 POST；Web 账本同步显示已签 → done、无 credit、until 到次日零点")
await test("PC已领", async () => {
  await withMock({
    "pc.GET": [info(state(true, "1500"))],
    "web.GET": [info(state(true, "1500", WEB_COPY))],
  }, async (calls) => {
    const r = await hooks.auth.checkin(getAuth([...webCookies, ...pcCookies]))
    assert(r.outcome === "done", `outcome=${r.outcome}`)
    assert(r.credit === undefined, `不应有 credit: ${r.credit}`)
    assert(count(calls, "pc", "POST") === 0 && count(calls, "web", "POST") === 0, "已领时不应 POST")
    assert(r.until === _internal.beijingDayTurn(), `until=${r.until}`)
  })
})

console.log("[D4] 只有 BDUSS 且 Web 已签：done 并锁到次日，静态文案不能让它变成 failed")
await test("只有BDUSS且Web已签", async () => {
  await withMock({
    "web.GET": [info(state(true, "1200", WEB_COPY))],
  }, async (calls) => {
    const r = await hooks.auth.checkin(getAuth(webCookies))
    assert(r.outcome === "done", `outcome=${r.outcome}（文案仍提示 PC 可领，但它是静态的）`)
    assert(r.until === _internal.beijingDayTurn(), `until=${r.until}`)
    assert(count(calls, "web", "POST") === 0, "Web 端只读，不应 POST")
    assert(calls.every((c) => c.end === "web"), "没有 PC Cookie 时只能请求 Web origin")
  })
})

console.log("[D5] 只有 BDUSS 且 Web 未签：只读报 inactive，不 POST、不谎报、不锁次日")
await test("只有BDUSS且Web未签", async () => {
  await withMock({
    "web.GET": [info(state(false, "1000", WEB_COPY))],
  }, async (calls) => {
    const r = await hooks.auth.checkin(getAuth(webCookies))
    assert(r.outcome === "inactive", `outcome=${r.outcome}`)
    assert(r.until === undefined, `未领取不应带 until: ${r.until}`)
    assert(r.message.includes("Web 端") && r.message.includes("未签到"), r.message)
    assert(count(calls, "web", "POST") === 0, "Web 端只读，不应 POST")
  })
})

console.log("[D6] 只有 console Cookie：只走 PC，不请求 Web")
await test("只有console cookie", async () => {
  await withMock({
    "pc.GET": [info(state(false, "1000")), info(state(true, "1300"))],
    "pc.POST": [postOk()],
  }, async (calls) => {
    const r = await hooks.auth.checkin(getAuth(pcCookies))
    assert(r.outcome === "claimed" && r.credit === 300, JSON.stringify(r))
    assert(calls.every((c) => c.end === "pc"), "只能请求 PC origin")
  })
})

console.log("[D7] PC 领取失败：保留失败原因，不自动重试、不谎报 done")
await test("PC领取失败", async () => {
  await withMock({
    "pc.GET": [info(state(false, "1000"))],
    "pc.POST": [json({ code: 500, success: false, message: "积分服务繁忙" })],
  }, async (calls) => {
    const r = await hooks.auth.checkin(getAuth(pcCookies))
    assert(r.outcome === "failed", `outcome=${r.outcome}`)
    assert(r.message.includes("积分服务繁忙"), r.message)
    assert(count(calls, "pc", "POST") === 1, "失败也不能自动重试 POST")
  })
})

console.log("[D8] POST 成功但 totalPoints 无差额：claimed 但不给 credit")
await test("POST成功无差额", async () => {
  await withMock({
    "pc.GET": [info(state(false, "1000")), info(state(true, "1000"))],
    "pc.POST": [postOk()],
  }, async () => {
    const r = await hooks.auth.checkin(getAuth(pcCookies))
    assert(r.outcome === "claimed", `outcome=${r.outcome}`)
    assert(r.credit === undefined, `不应有 credit: ${r.credit}`)
  })
})

console.log("[D9] 缺少 csrf：不请求、不 POST，明确缺少 bce-user-info")
await test("缺少csrf", async () => {
  await withMock({}, async (calls) => {
    const r = await hooks.auth.checkin(getAuth([{ name: "bce-sessionid", value: "synthetic-pc-session", domain: ".bce.baidu.com" }]))
    assert(r.outcome === "failed", `outcome=${r.outcome}`)
    assert(r.message.includes("bce-user-info"), r.message)
    assert(calls.length === 0, "缺少 csrf 时不应发起任何请求")
  })
})

console.log("[D10] 两端凭据都没有：failed 并说明缺什么，不发请求")
await test("两端凭据都缺", async () => {
  await withMock({}, async (calls) => {
    const r = await hooks.auth.checkin(getAuth([{ name: "other", value: "synthetic-other", domain: ".example.com" }]))
    assert(r.outcome === "failed", `outcome=${r.outcome}`)
    assert(r.message.includes("Web 端：缺少 BDUSS Cookie") && r.message.includes("PC 端：缺少 bce-sessionid / bce-user-info Cookie"), r.message)
    assert(calls.length === 0, "无可用凭据时不应发起任何请求")
  })
})

console.log("[D11] 410105：版本门禁错误，不标记登录失效、不重试")
await test("410105", async () => {
  await withMock({
    "pc.GET": [info(state(false, "1000"))],
    "pc.POST": [json({ code: 410105, success: false, message: "您当前版本无法参加此活动，请更新成最新版本" })],
  }, async (calls) => {
    const r = await hooks.auth.checkin(getAuth(pcCookies))
    assert(r.outcome === "failed", `outcome=${r.outcome}`)
    assert(r.versionGate === true, JSON.stringify(r))
    assert(r.signIn === undefined, `410105 不应标记登录失效: ${JSON.stringify(r)}`)
    assert(r.message.includes("410105"), r.message)
    assert(count(calls, "pc", "POST") === 1, "410105 不应自动重试 POST")
  })
})

console.log("[D12] 验证码 HTML：立即停止，不继续 Web、不标记登录失效")
await test("验证码HTML", async () => {
  await withMock({
    "pc.GET": [html("<!DOCTYPE html><html><body>请完成安全验证码</body></html>")],
  }, async (calls) => {
    const r = await hooks.auth.checkin(getAuth([...webCookies, ...pcCookies]))
    assert(r.outcome === "failed", `outcome=${r.outcome}`)
    assert(r.riskControl === true, JSON.stringify(r))
    assert(r.signIn === undefined, `验证码不应标记登录失效: ${JSON.stringify(r)}`)
    assert(calls.length === 1 && calls[0].end === "pc", "验证码后必须立即停止")
  })
})

console.log("[D13] Cookie 按目标 hostname 过滤，域不明 Cookie 不外发")
await test("Cookie域名隔离", async () => {
  const noDomain = { name: "no-domain", value: "synthetic-no-domain" }
  await withMock({
    "web.GET": [info(state(true, "1500"))],
    "pc.GET": [info(state(true, "1500"))],
  }, async (calls) => {
    const r = await hooks.auth.checkin(getAuth([...webCookies, ...pcCookies, noDomain]))
    assert(r.outcome === "done", JSON.stringify(r))
    const webHeader = calls.filter((c) => c.end === "web").map(cookieOf).join(" | ")
    const pcHeader = calls.filter((c) => c.end === "pc").map(cookieOf).join(" | ")
    assert(webHeader.includes("BDUSS=synthetic-web-bduss") && webHeader.includes("web-only=synthetic-web-only"), webHeader)
    assert(!webHeader.includes("pc-only") && !webHeader.includes("bce-sessionid") && !webHeader.includes("bce-user-info"), webHeader)
    assert(pcHeader.includes("bce-sessionid=synthetic-pc-session") && pcHeader.includes("pc-only=synthetic-pc-only"), pcHeader)
    assert(!pcHeader.includes("web-only") && !pcHeader.includes("no-domain"), pcHeader)
    assert(!webHeader.includes("no-domain"), webHeader)
    assert(_internal.buildCookieHeader([noDomain], "dumate.baidu.com") === "", "无域 Cookie 必须被拒绝")
  })
})

console.log("[D14] PC 请求保留动态 dumate-version + desktop 客户端头与 csrftoken；本机有设备 ID 时原样带上")
await test("PC头", async () => {
  await withMock({
    "pc.GET": [info(state(false, "1000")), info(state(true, "1300"))],
    "pc.POST": [postOk()],
  }, async (calls) => {
    const r = await hooks.auth.checkin(getAuth(pcCookies))
    assert(r.outcome === "claimed", JSON.stringify(r))
    const version = _internal.readDesktopAppVersion()
    const deviceId = _internal.readDeviceId()
    for (const call of calls) {
      assert(call.headers.get("dumate-version") === version, `dumate-version=${call.headers.get("dumate-version")}`)
      assert(call.headers.get("x-dumate-client-type") === "desktop", "PC client-type 应为 desktop")
      assert(call.headers.get("user-agent").includes(`DuMate/${version}`), "PC UA 版本应跟随桌面端")
      assert((call.headers.get("x-dumate-device-id") ?? "") === deviceId, "设备 ID 只能是桌面端自己的，没有就不发")
    }
    const post = calls.find((c) => c.method === "POST")
    assert(post.headers.get("csrftoken") === "synthetic-pc-csrf", "PC POST 缺 csrftoken")
    assert(post.headers.get("x-requested-with") === "XMLHttpRequest", "PC POST 缺 XHR 头")
    assert(post.headers.get("origin") === "https://console.bce.baidu.com", "PC Origin 错误")
  })
})

console.log("[D15] PC 签到 POST 带 riskContext：字段齐全、SDK 令牌为空串、设备哈希与 BAIDUID 取本机真实值")
await test("riskContext请求体", async () => {
  await withMock({
    "pc.GET": [info(state(false, "1000")), info(state(true, "1500"))],
    "pc.POST": [postOk()],
  }, async (calls) => {
    const r = await hooks.auth.checkin(getAuth([...pcCookies, { name: "BAIDUID", value: "synthetic-baiduid", domain: ".baidu.com" }]))
    assert(r.outcome === "claimed", JSON.stringify(r))
    const post = calls.find((c) => c.method === "POST")
    const body = JSON.parse(post.init.body)
    assert(Object.keys(body).join() === "riskContext", `body 应只含 riskContext: ${Object.keys(body)}`)
    const rc = body.riskContext
    assert(rc.app === "universe" && rc.js_env === "h5", `app/js_env: ${rc.app}/${rc.js_env}`)
    assert(rc.jt === "" && rc.z === "" && rc.oz === "", "风控 SDK 令牌拿不到时必须是空串，不得编造")
    assert(rc.ver === _internal.readDesktopAppVersion() && rc.ua === _internal.currentUserAgent(), "ver/ua 应与请求头一致")
    assert(rc.baiduid === "synthetic-baiduid", `baiduid=${rc.baiduid}`)
    const hash = /^\d+\|[a-z]+\.([a-f0-9]{64})$/i.exec(_internal.readDeviceId())?.[1] ?? ""
    assert((rc.c ?? "") === hash, `c 应为设备 ID 的 sha256，没有设备 ID 则不带: ${rc.c}`)
  })
})

console.log("[D16] Web 端请求形态：client-type web、不发 dumate-version、浏览器 UA/Origin/Referer、不伪造设备 ID")
await test("Web头", async () => {
  await withMock({
    "web.GET": [info(state(true, "1500", WEB_COPY))],
  }, async (calls) => {
    const r = await hooks.auth.checkin(getAuth(webCookies))
    assert(r.outcome === "done", JSON.stringify(r))
    for (const call of calls) {
      assert(call.headers.get("x-dumate-client-type") === "web", "Web 端应按 web 账本读取")
      assert(call.headers.get("dumate-version") === null, "Web 端不发 dumate-version（浏览器没有版本可报，低版本会被 410105 拒绝）")
      assert(call.headers.get("x-dumate-device-id") === null, "不伪造设备 ID")
      assert(!call.headers.get("user-agent").includes("Electron/"), "Web UA 不应伪装 Electron")
      assert(call.headers.get("origin") === "https://dumate.baidu.com", "Web Origin 错误")
      assert(call.headers.get("referer") === "https://dumate.baidu.com/app", "Web Referer 错误")
    }
  })
})

console.log("[D17] 重复调用：领满后不再 POST；每次 checkin PC 端最多 POST 一次")
await test("重复调用", async () => {
  await withMock({
    "pc.GET": [info(state(false, "1000")), info(state(true, "1500")), info(state(true, "1500"))],
    "pc.POST": [postOk()],
    "web.GET": [info(state(true, "1500")), info(state(true, "1500"))],
  }, async (calls) => {
    const auth = getAuth([...webCookies, ...pcCookies])
    const first = await hooks.auth.checkin(auth)
    const second = await hooks.auth.checkin(auth)
    assert(first.outcome === "claimed" && first.credit === 500, JSON.stringify(first))
    assert(second.outcome === "done" && second.credit === undefined, JSON.stringify(second))
    assert(count(calls, "pc", "POST") === 1, "重复调用不应重复 POST")
  })
})

console.log("[D18] totalPoints 负差额：不产生负 credit")
await test("负差额", async () => {
  await withMock({
    "pc.GET": [info(state(false, "1000")), info(state(true, "900"))],
    "pc.POST": [postOk()],
  }, async () => {
    const r = await hooks.auth.checkin(getAuth(pcCookies))
    assert(r.outcome === "claimed", `outcome=${r.outcome}`)
    assert(r.credit === undefined, `不应有负 credit: ${r.credit}`)
  })
})

console.log("[D19] 状态解析失败保留两端结果：Web 失败不能吞掉 PC 到账")
await test("解析失败", async () => {
  await withMock({
    "web.GET": [info({ totalPoints: "1000" })],
    "pc.GET": [info(state(false, "1000")), info(state(true, "1300"))],
    "pc.POST": [postOk()],
  }, async () => {
    const r = await hooks.auth.checkin(getAuth([...webCookies, ...pcCookies]))
    assert(r.outcome === "claimed" && r.credit === 300, JSON.stringify(r))
    assert(r.message.includes("Web 端") && r.message.includes("解析失败"), r.message)
  })
})

console.log("[D20] 部分失败分别说明：PC 接口错误 + Web 未签 → failed、不锁到次日")
await test("部分失败", async () => {
  await withMock({
    "pc.GET": [info(state(false, "1200"))],
    "pc.POST": [json({ code: 500, success: false, message: "PC 服务繁忙" })],
    "web.GET": [info(state(false, "1200"))],
  }, async () => {
    const r = await hooks.auth.checkin(getAuth([...webCookies, ...pcCookies]))
    assert(r.outcome === "failed", `outcome=${r.outcome}`)
    assert(r.message.includes("Web 端") && r.message.includes("PC 端") && r.message.includes("PC 服务繁忙"), r.message)
    assert(r.until === undefined, "失败应保持可重试，不应 until 到次日")
  })
})

console.log("[D21] 登录过期立即停止：不继续另一端、不自动重试")
await test("登录过期", async () => {
  await withMock({
    "pc.GET": [json({ code: 401, success: false, message: "登录凭证已过期，请重新登录" })],
  }, async (calls) => {
    const r = await hooks.auth.checkin(getAuth([...webCookies, ...pcCookies]))
    assert(r.outcome === "failed" && r.signIn === "expired", JSON.stringify(r))
    assert(calls.length === 1 && calls[0].end === "pc", "登录过期后必须立即停止")
  })
})

console.log("[D22] PC 已领 + after GET 抛错：inactive 且不锁到次日")
await test("done加afterGET抛错", async () => {
  await withMock({
    "web.GET": [info(state(true, "1200"))],
    "pc.GET": [info(state(false, "1200")), new Error("after info unavailable")],
    "pc.POST": [postOk()],
  }, async () => {
    const r = await hooks.auth.checkin(getAuth([...webCookies, ...pcCookies]))
    assert(r.outcome === "inactive", `outcome=${r.outcome}`)
    assert(r.until === undefined, `未确认结果不应带 until: ${r.until}`)
    assert(r.message.includes("Web 端") && r.message.includes("PC 端") && r.message.includes("状态确认失败"), r.message)
  })
})

console.log("[D23] PC after.hasIssued=false：inactive 且不锁到次日")
await test("after未到账", async () => {
  await withMock({
    "web.GET": [info(state(true, "1200"))],
    "pc.GET": [info(state(false, "1200")), info(state(false, "1200"))],
    "pc.POST": [postOk()],
  }, async () => {
    const r = await hooks.auth.checkin(getAuth([...webCookies, ...pcCookies]))
    assert(r.outcome === "inactive", `outcome=${r.outcome}`)
    assert(r.until === undefined, `未到账结果不应带 until: ${r.until}`)
    assert(r.message.includes("Web 端") && r.message.includes("PC 端") && r.message.includes("尚未到账"), r.message)
  })
})

console.log(process.exitCode ? "\n== 有失败项 ==" : "\n== 全部通过 ==")
