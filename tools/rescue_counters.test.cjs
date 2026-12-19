"use strict"

require("./test-workflow/bootstrap.cjs").bootstrap()

const assert = require("node:assert/strict")
const fs = require("node:fs")
const { randomUUID } = require("node:crypto")
const os = require("node:os")
const path = require("node:path")

const restore = require("./helpers/install-bundled-gameplay-snapshot.cjs").installBundledGameplaySnapshot()
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rescue-counters-"))
process.env.WDFP_DATABASE_DIR = dir
let db

function cleanup() {
    if (db?.open) db.close()
    restore()
    fs.rmSync(dir, { recursive: true, force: true })
}
process.once("exit", cleanup)

const { initializeDatabase } = require("../src/data")
const { getDb } = require("../src/data/db")
initializeDatabase()
db = getDb()

const { insertAccountSync } = require("../src/data/domains/account")
const { insertDefaultPlayerSync } = require("../src/data/domains/player")
const account = insertAccountSync({ appId: "wf_cn", idpAlias: "", idpCode: "t", idpId: `rc-${randomUUID()}`, status: "normal" })
const playerId = insertDefaultPlayerSync(account.id).id

const { addMissionCounterSync, getMissionCounterValueSync } = require("../src/lib/mission/mission-counters")
const {
    recordRescueBattleMissionCountersSync,
    rescueClearQuery,
    newbieRescueClearQuery,
} = require("../src/lib/mission/rescue-battle-counters")

const q = (cat, id) => db.prepare(
    "SELECT progress FROM players_category_missions WHERE player_id=? AND category=? AND id=?"
).get(playerId, cat, id)

// 通用计数器 add/get 与 qualifier 隔离
addMissionCounterSync(playerId, rescueClearQuery(), 1)
addMissionCounterSync(playerId, rescueClearQuery(2), 1)
assert.equal(getMissionCounterValueSync(playerId, rescueClearQuery()), 1)
assert.equal(getMissionCounterValueSync(playerId, rescueClearQuery(2)), 1)
assert.equal(getMissionCounterValueSync(playerId, rescueClearQuery(3)), 0)
assert.equal(getMissionCounterValueSync(playerId, newbieRescueClearQuery()), 0)

// 1026002 的末位是 2，客户端实际难度是高级（3）。
recordRescueBattleMissionCountersSync(playerId, { rescue: true, newbieRescue: true, questCategory: 2, questId: 1026002 })
assert.equal(getMissionCounterValueSync(playerId, rescueClearQuery()), 2, "总救援计数")
assert.equal(getMissionCounterValueSync(playerId, rescueClearQuery(2)), 1, "不能误计为中级")
assert.equal(getMissionCounterValueSync(playerId, rescueClearQuery(3)), 1, "高级限定计数")
assert.equal(getMissionCounterValueSync(playerId, newbieRescueClearQuery()), 1, "新手救援计数")
assert.equal(q(1, 64)?.progress, 1, "高级常驻任务")
assert.equal(q(1, 63)?.progress ?? 0, 0, "中级常驻任务")

// 降临任务同时核对活动 ID 和可选难度列表。
recordRescueBattleMissionCountersSync(playerId, { rescue: true, newbieRescue: false, questCategory: 7, questId: 5003 })
assert.equal(q(2, 120017)?.progress, 1, "不限难度的每日救援任务")
assert.equal(q(3, 1561)?.progress ?? 0, 0, "高级不能推进中级活动任务")
assert.equal(q(3, 1563)?.progress, 1, "高级可以推进匹配的活动任务")

// 降临任务列表（主数据 quest_range 末列）是活动内关卡序号（关卡 ID 末三位），
// 不是难度档：5004 的难度是高级+（5）、3004 是高级（3），序号都是 4。
recordRescueBattleMissionCountersSync(playerId, { rescue: true, newbieRescue: false, questCategory: 7, questId: 5004 })
assert.equal(q(3, 1563)?.progress, 2, "高级+（序号 4）推进高级及以上活动任务")
assert.equal(q(3, 1561)?.progress ?? 0, 0, "高级+不能推进中级活动任务")
recordRescueBattleMissionCountersSync(playerId, { rescue: true, newbieRescue: false, questCategory: 7, questId: 3004 })
assert.equal(q(3, 1410)?.progress, 1, "高级（序号 4）推进高级及以上活动任务")
assert.equal(q(3, 1408)?.progress ?? 0, 0, "高级不能推进中级活动任务")
recordRescueBattleMissionCountersSync(playerId, { rescue: true, newbieRescue: false, questCategory: 7, questId: 3002 })
assert.equal(q(3, 1408)?.progress, 1, "中级（序号 2）推进中级活动任务")
assert.equal(q(3, 1410)?.progress, 1, "中级不能推进高级及以上活动任务")
recordRescueBattleMissionCountersSync(playerId, { rescue: true, newbieRescue: false, questCategory: 7, questId: 4004 })
assert.equal(q(3, 1524)?.progress, 1, "高级（序号 4）推进高级及以上活动任务")
assert.equal(q(3, 1563)?.progress, 2, "其他活动的任务不受影响")

// 1006003 是超级（4）。只有新手救援资格时不会推进难度限定任务。
recordRescueBattleMissionCountersSync(playerId, { rescue: false, newbieRescue: true, questCategory: 2, questId: 1006003 })
assert.equal(getMissionCounterValueSync(playerId, newbieRescueClearQuery()), 2)
assert.equal(q(1, 87)?.progress ?? 0, 0)
recordRescueBattleMissionCountersSync(playerId, { rescue: true, newbieRescue: false, questCategory: 2, questId: 1006003 })
assert.equal(q(1, 87)?.progress, 1, "超级常驻任务")
assert.equal(q(1, 64)?.progress, 1, "超级不能推进高级任务")

recordRescueBattleMissionCountersSync(playerId, { rescue: false, newbieRescue: false, questCategory: 2, questId: 1026003 })
assert.equal(getMissionCounterValueSync(playerId, rescueClearQuery()), 8, "非救援战斗不得改变救援计数")

console.log("rescue counters tests passed")
