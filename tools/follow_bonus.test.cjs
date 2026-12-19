"use strict"

// 关注奖励（follow_bonus_info v4）回归：
// - 方向行内嵌计数：A→B 单向计数、单向显示；互关各自独立
// - 开战增量：StartBattle 配对 +10（单事务、每方向一行）
// - 取关清零：删行即清（无独立钩子）；重关注从 0 起
// - 官方上限：单好友 9990（999 局）、合计 9990×2 = 19980
// - 上限可配置：FOLLOW_BONUS_VALUE_CAP（默认 9990；非法值启动失败）
// - 无关注边：字段省略（build 返回 null）

const assert = require("node:assert/strict")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")

require("./test-workflow/bootstrap.cjs").bootstrap()

const restoreContentSnapshot = require("./helpers/install-bundled-gameplay-snapshot.cjs")
    .installBundledGameplaySnapshot()
process.once("exit", () => restoreContentSnapshot())

const databaseDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "follow-bonus-"))
const previousDataDirectory = process.env.DATA_DIR
const previousSocialDbPath = process.env.MULTI_SOCIAL_DB_PATH
// 上限在模块加载时读取环境变量：固定按默认上限跑，不受外层环境影响
const previousFollowBonusCap = process.env.FOLLOW_BONUS_VALUE_CAP
delete process.env.MULTI_SOCIAL_DB_PATH
delete process.env.FOLLOW_BONUS_VALUE_CAP
process.env.DATA_DIR = databaseDirectory
process.once("exit", () => {
    if (previousDataDirectory === undefined) delete process.env.DATA_DIR
    else process.env.DATA_DIR = previousDataDirectory
    if (previousSocialDbPath === undefined) delete process.env.MULTI_SOCIAL_DB_PATH
    else process.env.MULTI_SOCIAL_DB_PATH = previousSocialDbPath
    if (previousFollowBonusCap === undefined) delete process.env.FOLLOW_BONUS_VALUE_CAP
    else process.env.FOLLOW_BONUS_VALUE_CAP = previousFollowBonusCap
    fs.rmSync(databaseDirectory, { recursive: true, force: true })
})

const data = require("../src/data")
const { getDb } = require("../src/data/db")
const {
    deleteSharedFollowEdgeAsync,
    getCoopBonusCountsSync,
    incrementCoopBonusCountsSync,
    upsertSharedFollowEdgeAsync,
} = require("../src/data/domains/social-follow")
const { buildFollowBonusInfo, incrementFollowBonusForBattle } = require("../src/lib/follow-bonus")

data.initializeDatabase()
const db = getDb()

const A = 61000101
const B = 61000102
const C = 61000103

async function edge(follower, followed, count = 0) {
    await upsertSharedFollowEdgeAsync(follower, followed, 1_000_000)
    if (count > 0) {
        db.prepare("UPDATE social_follows SET coop_bonus_count = ? WHERE follower_viewer_id = ? AND followed_viewer_id = ?")
            .run(count, follower, followed)
    }
}

(async () => {
// ---- 无关注边：null（字段省略语义） ----
{
    assert.equal(buildFollowBonusInfo(A, [B, C]), null)
}

// ---- 单向：A→B（B 未回关）——A 看到计数，B 看不到 A ----
{
    await edge(A, B)
    const forA = buildFollowBonusInfo(A, [B, C])
    assert.ok(forA !== null)
    assert.equal(forA.viewerId, A)
    assert.deepEqual(forA.followBonusList, { [String(B)]: 0 }, "无增量时显示计数 0")
    assert.equal(forA.totalFollowBonus, 0)

    const forB = buildFollowBonusInfo(B, [A, C])
    assert.equal(forB, null, "B 未关注 A：B 视角无条目")

    // B 回关 → 互关：双方各自独立计数（都从 0 起，各显示 10）
    await edge(B, A)
    const forB2 = buildFollowBonusInfo(B, [A])
    assert.deepEqual(forB2.followBonusList, { [String(A)]: 0 }, "互关后 B 视角独立计数 0")
}

// ---- 共斗增量：配对只覆盖已存在的方向行 ----
{
    // 成员 [A,B,C]：已存在边 A→B、B→A；C 无任何边
    // 增量前计数为 0（此前 assert 只做了显示预支，未入库）→ 首局后计数 = 10
    incrementFollowBonusForBattle([A, B, C])
    assert.equal(getCoopBonusCountsSync(A, [B])[B], 10, "A→B 计数首局 +10")
    assert.equal(getCoopBonusCountsSync(B, [A])[A], 10, "B→A 计数独立首局 +10")
    assert.equal(getCoopBonusCountsSync(A, [C])[C] ?? 0, 0, "无边不记账")
    assert.equal(getCoopBonusCountsSync(C, [A])[A] ?? 0, 0)

    // 一局已计：显示 10（第 1 把）
    const forA = buildFollowBonusInfo(A, [B])
    assert.equal(forA.followBonusList[String(B)], 10, "一局已计 → 显示 10")
    assert.equal(forA.totalFollowBonus, 10)

    // 第二局开战：计数 20 → 显示 20（第 2 把）
    incrementFollowBonusForBattle([A, B, C])
    const forA2 = buildFollowBonusInfo(A, [B])
    assert.equal(forA2.followBonusList[String(B)], 20, "两局已计 → 显示 20")
}

// ---- 取关清零：删行即清；重关注从 0 起 ----
{
    await deleteSharedFollowEdgeAsync(A, B)
    assert.equal(getCoopBonusCountsSync(A, [B])[B] ?? 0, 0, "取关后计数清零")
    assert.equal(buildFollowBonusInfo(A, [B]), null, "取关后无条目")

    await edge(A, B)
    assert.equal(getCoopBonusCountsSync(A, [B])[B], 0, "重关注新行从 0 起")
    const forA = buildFollowBonusInfo(A, [B])
    assert.equal(forA.followBonusList[String(B)], 0, "重关注未开战显示 0")
}

// ---- 官方上限：单好友 9990（999 局），合计 9990×2 = 19980 ----
{
    db.prepare("DELETE FROM social_follows").run()
    await edge(A, B, 9_980)
    incrementFollowBonusForBattle([A, B])
    assert.equal(getCoopBonusCountsSync(A, [B])[B], 9_990, "9980 +10 恰好封顶 9990")
    incrementFollowBonusForBattle([A, B])
    assert.equal(getCoopBonusCountsSync(A, [B])[B], 9_990, "封顶后不再增长")
    const forA = buildFollowBonusInfo(A, [B])
    assert.equal(forA.followBonusList[String(B)], 9_990, "显示值钳 9990")
    assert.equal(forA.totalFollowBonus, 9_990)

    await edge(A, C, 9_990)
    const both = buildFollowBonusInfo(A, [B, C])
    assert.equal(both.followBonusList[String(B)], 9_990)
    assert.equal(both.followBonusList[String(C)], 9_990)
    assert.equal(both.totalFollowBonus, 19_980, "双队友满额合计 19980")
}

// ---- 上限可配置：FOLLOW_BONUS_VALUE_CAP（正整数，启动时读取；默认官服 9990）----
{
    const socialFollowPath = require.resolve("../src/data/domains/social-follow")
    const followBonusPath = require.resolve("../src/lib/follow-bonus")
    delete require.cache[socialFollowPath]
    delete require.cache[followBonusPath]
    process.env.FOLLOW_BONUS_VALUE_CAP = "250"
    try {
        const configured = require(socialFollowPath)
        const { buildFollowBonusInfo: buildConfigured } = require(followBonusPath)
        assert.equal(configured.COOP_BONUS_PER_FRIEND_CAP, 250)

        // 余额钳到配置值（240 + 10 = 250）；越过上限的存量只在下发时钳；
        // 合计上限随之为配置值 × 2
        db.prepare("DELETE FROM social_follows").run()
        await edge(A, B, 240)
        await edge(A, C, 300)
        configured.incrementCoopBonusCountsSync([{ followerViewerId: A, followedViewerId: B }])
        assert.equal(getCoopBonusCountsSync(A, [B])[B], 250, "计数钳到配置的上限")
        // 上限下调后已超限的存量不得被截断（余额是玩家的累计资产），只是停止增长
        configured.incrementCoopBonusCountsSync([{ followerViewerId: A, followedViewerId: C }])
        assert.equal(getCoopBonusCountsSync(A, [C])[C], 300, "超过上限的存量保持不变")
        const forA = buildConfigured(A, [B, C])
        assert.deepEqual(
            forA.followBonusList,
            { [String(B)]: 250, [String(C)]: 250 },
            "下发值钳到配置的上限",
        )
        assert.equal(forA.totalFollowBonus, 500, "合计上限随之为配置值 × 2")

        // 非法值：模块加载即抛错（启动期暴露），不静默回落默认
        for (const invalid of ["0", "abc", "1.5", "-1", ""]) {
            delete require.cache[socialFollowPath]
            process.env.FOLLOW_BONUS_VALUE_CAP = invalid
            assert.throws(
                () => require(socialFollowPath),
                /FOLLOW_BONUS_VALUE_CAP must be a positive integer/,
                `FOLLOW_BONUS_VALUE_CAP=${JSON.stringify(invalid)} 应被拒绝`,
            )
        }
    } finally {
        // 回到文件头部清除后的状态，恢复默认上限的模块实例
        delete process.env.FOLLOW_BONUS_VALUE_CAP
        delete require.cache[socialFollowPath]
        delete require.cache[followBonusPath]
        require(socialFollowPath)
        require(followBonusPath)
    }
}

// ---- 双队友聚合 + 自边保护 ----
{
    db.prepare("DELETE FROM social_follows").run()
    await edge(A, B)
    await edge(A, C)
    const forA = buildFollowBonusInfo(A, [B, C])
    assert.deepEqual(forA.followBonusList, { [String(B)]: 0, [String(C)]: 0 })
    assert.equal(forA.totalFollowBonus, 0, "合计 = Σ逐人")

    // 自我配对被 increment 跳过（无 A→A 行，亦不抛错）
    assert.doesNotThrow(() => incrementFollowBonusForBattle([A]))
}

// ---- start 早于 StartBattle 的非主流时序：显示上一把的值（滞后一局，自愈） ----
{
    // 此块时 A→B 计数为 0（前面已 DELETE 重建）：无增量时 start 显示 0
    const before = buildFollowBonusInfo(A, [B]).followBonusList[String(B)]
    assert.equal(before, 0, "无增量时 start 显示计数 0")
}
})().catch(error => {
    console.error(error)
    process.exitCode = 1
})

console.log("follow bonus: all assertions passed")

