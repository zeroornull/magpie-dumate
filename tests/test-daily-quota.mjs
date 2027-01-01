// Regression tests for the check-in (login_bonus) window and per-pack expiry (#15).
// Real quota_overview sources (2027-01-01): check-in = "login_bonus" (product dumate,
// 500/day, ~30 days), event gift = "event_bonus" (e.g. 5,000 pts, product comate,
// 7 days) — both live in `incremental`; paid subscription credits live in
// `subscription`. Older versions/tests called the check-in source "daily_login_grant".
import { DuMatePlugin } from "../index.mjs"

const ok = (n) => console.log(`  PASS ${n}`)
const fail = (n, e) => { console.error(`  FAIL ${n}:`, e?.message ?? e); process.exitCode = 1 }
const hooks = await DuMatePlugin({})
const seat = { type: "oauth", cookies: [{ name: "bce-sessionid", value: "v15", domain: ".baidu.com" }], source: "manual" }
const realFetch = globalThis.fetch
const pack = (source, used, total, expireDate, status = "active", extra = {}) => ({ source, usedPoints: String(used), totalPoints: String(total), expireDate: String(expireDate), status, ...extra })

async function usage(incremental, subscription = []) {
  const used = [...incremental, ...subscription].reduce((n, p) => n + Number(p.usedPoints || 0), 0)
  const total = [...incremental, ...subscription].reduce((n, p) => n + Number(p.totalPoints || 0), 0)
  globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input?.url ?? ""
    if (url.includes("quota_overview")) return new Response(JSON.stringify({ code: 0, result: { totalPoints: String(total), usedPoints: String(used), subscription, incremental } }), { status: 200 })
    if (url.includes("loginBonusInfo")) return new Response(JSON.stringify({ code: 0, result: { totalTimes: 1, hasIssued: true } }), { status: 200 })
    throw new Error("unexpected request: " + url)
  }
  const u = await hooks.auth.usage(async () => seat)
  if (u.error) throw new Error(u.error)
  return u
}

function expect(cond, message) { if (!cond) throw new Error(message) }

try {
  // Real check-in packs: two login_bonus grants with different expiry dates.
  // The source window aggregates the whole check-in bucket; expiry fields keep
  // only the earliest still-active remainder.
  {
    const u = await usage([
      pack("login_bonus", 40, 100, 1796140800),
      pack("login_bonus", 0, 500, 1798646399),
    ])
    // PR#8 adds an optional "最近到期" text row; it is not a balance window.
    expect(u.windows.filter((w) => w.text !== true).length === 2, "check-in and total windows should be separate")
    const exp = u.windows.find((w) => w.name === "最近到期")
    // Host contract: an informational row must not look like a percentage
    // window. Numeric `used` makes magpie drop `text` on store; `aside` keeps
    // it out of routing/aggregation.
    expect(exp && exp.text === true && exp.aside === true && !("used" in exp), "最近到期 must be a pure text aside row: " + JSON.stringify(exp))
    const d = u.windows[0]
    expect(d.name === "签到积分" && d.aside === true, "check-in window must be an aside view, not a second balance")
    expect(d.display === "40.00 / 600.00 · 剩 560.00", "check-in used/remaining: " + d.display)
    expect(d.runsOutAt === new Date(1796140800 * 1000).toISOString(), "earliest active check-in pack expiry: " + d.runsOutAt)
    expect(d.runsOut === 60, "check-in expiry must be the earliest pack remainder: " + d.runsOut)
    const total = u.windows[1]
    expect(total.name === "Points", "Points must stay the second window when check-in exists")
    expect(total.runsOut === 60, "soonest pack expiry must also be the remainder: " + total.runsOut)
    ok("partial check-in pack: 40 / 600 across the bucket, earliest remaining 60, runsOut=60")
  }

  // A fully spent pack stays visible in the bucket's used/total, but only the
  // active pack's remainder can expire.
  {
    const u = await usage([
      pack("login_bonus", 100, 100, 1796140800, "used"),
      pack("login_bonus", 0, 500, 1798646399),
    ])
    const d = u.windows[0]
    expect(d.display === "100.00 / 600.00 · 剩 500.00", "spent pack should still count toward used/total: " + d.display)
    expect(d.runsOutAt === new Date(1798646399 * 1000).toISOString(), "only the active pack expires: " + d.runsOutAt)
    expect(d.runsOut === 500, "active pack remainder: " + d.runsOut)
    const total = u.windows[1]
    expect(total.runsOut === 500, "the next pack should use its own remaining points: " + total.runsOut)
    ok("spent check-in pack remains in used/total, contributes no expiry; active pack carries 500")
  }

  // Same-day packs are aggregated without inventing a fixed 100-point grant.
  {
    const u = await usage([
      pack("login_bonus", 10, 80, 1796140800),
      pack("login_bonus", 20, 120, 1796140800),
    ])
    const d = u.windows[0]
    expect(d.display === "30.00 / 200.00 · 剩 170.00", "same-day aggregation: " + d.display)
    expect(d.runsOut === 170, "same-day expiry remainder: " + d.runsOut)
    ok("same-day packs aggregate using vendor-provided totals")
  }

  // A lone login_bonus pack is the real check-in source and must produce the
  // check-in window (the old code only matched the obsolete "daily_login_grant").
  {
    const u = await usage([pack("login_bonus", 25, 500, 1798646399)])
    const d = u.windows[0]
    expect(d.name === "签到积分" && d.display === "25.00 / 500.00 · 剩 475.00", "login_bonus must produce the check-in window: " + JSON.stringify(d))
    expect(d.runsOut === 475, "check-in expiry must use its remainder: " + d.runsOut)
    expect(u.windows[1].name === "Points" && u.windows[1].runsOut === 475, "Points expiry: " + JSON.stringify(u.windows[1]))
    ok("login_bonus is the check-in source: 25 / 500, 475 left, runsOut=475")
  }

  // The same wallet contains a Comate-product event gift (real quota_overview
  // 2027-01-01: 5,000 pts, source event_bonus, product comate, 7-day expiry).
  // It must be shown as an event-gift source, not counted as check-in.
  {
    const u = await usage([
      pack("login_bonus", 0, 500, 1798732800),
      pack("event_bonus", 5000, 5000, 1798828583, "active", { product: "comate" }),
    ])
    const checkin = u.windows.find((w) => w.name === "签到积分")
    expect(checkin && checkin.display === "0.00 / 500.00 · 剩 500.00", "check-in bucket: " + JSON.stringify(checkin))
    const event = u.windows.find((w) => w.name === "活动赠送（comate）")
    expect(event && event.aside === true, "Comate event gift must be shown: " + JSON.stringify(u.windows))
    expect(event.display === "5000.00 / 5000.00 · 剩 0.00", "event gift used/total: " + event.display)
    expect(event.runsOut === undefined && event.runsOutAt === undefined, "a fully spent event gift has nothing left to expire")
    const points = u.windows.find((w) => w.name === "Points")
    expect(points.display === "5000.00 / 5500.00", "Points includes both sources: " + points.display)
    expect(points.runsOut === 500, "only the check-in remainder expires: " + points.runsOut)
    ok("Comate event_bonus 5,000 is visible in the shared wallet; Points = 5,500 total / 5,000 used")
  }

  // Paid subscription credits are a separate source and keep their own aside view.
  {
    const u = await usage([], [{ status: "active", expireDate: "1799999999", totalPoints: "25000", usedPoints: "5000" }])
    const sub = u.windows.find((w) => w.name === "订阅积分")
    expect(sub && sub.aside === true, "subscription bucket must be shown: " + JSON.stringify(u.windows))
    expect(sub.display === "5000.00 / 25000.00 · 剩 20000.00", "subscription used/total: " + sub.display)
    expect(sub.runsOut === 20000, "subscription remainder expiry: " + sub.runsOut)
    const points = u.windows.find((w) => w.name === "Points")
    expect(points.runsOut === 20000, "Points soonest expiry: " + points.runsOut)
    ok("subscription credits: 5,000 / 25,000 used, 20,000 remaining and expiring")
  }
} catch (e) { fail("daily quota regressions", e) } finally { globalThis.fetch = realFetch }

console.log(process.exitCode ? "\n== 有失败项 ==" : "\n== 全部通过 ==")
