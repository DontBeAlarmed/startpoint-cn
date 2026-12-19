"use strict";

// 全表列语义字典守卫（R-dictionary 基座）：
// 1. 完备性审计——高价值表的服务端携带字段必须在客户端字典中有列与状态记录
//    （消灭"从未清点"），丢弃列必须显式分类；
// 2. config 值漂移守卫——assets/config.json 全键 vs config_iosbundled 权威 CSV；
// 3. 字典自身完整性——inventory 每条目都有产出文件、无 unparsed-fragment 的表
//    其列数与客户端 param1 上界一致。

const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const test = require("node:test")

const projectRoot = path.resolve(__dirname, "..")
const dictRoot = path.join(projectRoot, "docs/master-dictionary")
const inventory = JSON.parse(fs.readFileSync(
    path.join(projectRoot, "tools/master-dictionary/inventory.json"), "utf8",
))
const aliases = JSON.parse(fs.readFileSync(
    path.join(projectRoot, "tools/master-dictionary/aliases.json"), "utf8",
))
const bundleKeyAliases = JSON.parse(fs.readFileSync(
    path.join(projectRoot, "tools/master-dictionary/bundle-key-aliases.json"), "utf8",
))

function loadDictionary(tableName) {
    const resolved = aliases[tableName] ?? tableName
    return JSON.parse(fs.readFileSync(path.join(dictRoot, `${resolved}.json`), "utf8"))
}

function collectBundleKeys(value, keys, depth = 0) {
    if (depth > 6 || value === null || typeof value !== "object") return
    if (Array.isArray(value)) {
        for (const item of value) collectBundleKeys(item, keys, depth + 1)
        return
    }
    for (const [key, child] of Object.entries(value)) {
        keys.add(key)
        collectBundleKeys(child, keys, depth + 1)
    }
}

test("completeness audit: high-value tables' server-carried fields are all inventoried", () => {
    const audited = [
        "boss_battle_quest", "config", "mission_regular", "mission_daily", "mission_event",
        "main_quest", "ex_quest", "character_quest", "raid_event_quest", "item",
        "gacha", "mail",
        // 关卡类第二批：客户端 Values 类以具名字段承载战斗列的表。其余关卡表的
        // 战斗列在客户端是结构字面量绑定（生成器尚未收割），字典里没有对应列，
        // 待生成器补齐后再登记。
        "world_story_event_boss_battle_quest", "solo_time_attack_event_quest",
        "daily_exp_mana_event_quest", "daily_week_event_quest", "carnival_event_quest",
        "rush_event_quest", "score_attack_event_quest",
    ]
    for (const serverTable of audited) {
        const bundlePath = path.join(projectRoot, "assets", `${serverTable}.json`)
        if (!fs.existsSync(bundlePath)) continue
        const dictionary = loadDictionary(serverTable)
        const dictionaryNames = new Set(dictionary.columns.map(column => column.name))
        const keys = new Set()
        collectBundleKeys(JSON.parse(fs.readFileSync(bundlePath, "utf8")), keys)
        const dataKeys = [...keys].filter(key => (
            // 排除行主键（数字 id / 通用非数据键）——它们不是列语义
            !/^(id|player_id|version|_comment)$/.test(key) && !/^\d+$/.test(key)
        ))
        const aliases = bundleKeyAliases[serverTable] ?? {}
        const missing = []
        for (const key of dataKeys) {
            const snake = key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase()
            const aliased = aliases[key]
            const known = dictionaryNames.has(snake) || dictionaryNames.has(key)
                || (aliased !== undefined && (
                    aliased === "__server-only__"
                    || aliased === "__server-derived__"
                    || aliased === "__cross-table__"
                    || dictionaryNames.has(aliased)
                ))
            if (!known) missing.push(key)
        }
        assert.deepEqual(missing, [],
            `${serverTable}: 服务端携带但客户端字典无此列（键名映射缺口）`)
        // 丢弃列必须显式分类（全部列都有 status 即满足；抽查计数）
        const unclassified = dictionary.columns.filter(column => column.status === undefined)
        assert.equal(unclassified.length, 0, `${serverTable}: 存在未分类列`)
    }
})

test("config drift guard: assets/config.json vs the decoded config_iosbundled authority", () => {
    const csv = fs.readFileSync(
        path.join(projectRoot, "tools/master-dictionary/fixtures/config_iosbundled.csv"), "utf8",
    ).trim()
    const clientValues = csv.split(",")
    const configValues = JSON.parse(fs.readFileSync(
        path.join(projectRoot, "assets/config.json"), "utf8",
    ))
    const configDictionary = loadDictionary("config")
    // 字典列序=ConfigValues 声明序=CSV 序；逐列断言 config.json 值一致
    const mismatches = []
    let compared = 0
    for (const column of configDictionary.columns) {
        if (column.index === null || column.index >= clientValues.length) continue
        const expectedRaw = clientValues[column.index]
        const actual = configValues[column.name]
        if (actual === undefined) { mismatches.push(`${column.name}: missing`); continue }
        const expectedNumber = Number(expectedRaw)
        if (Number.isFinite(expectedNumber) && Number.isFinite(Number(actual))) {
            if (Number(actual) !== expectedNumber) mismatches.push(`${column.name}: ${actual} != ${expectedRaw}`)
        } else if (String(actual) !== expectedRaw) {
            mismatches.push(`${column.name}: ${actual} != ${expectedRaw}`)
        }
        compared++
    }
    assert.deepEqual(mismatches, [], "config.json 与客户端真值漂移")
    assert.ok(compared >= 45, `config 守卫覆盖列数不足（${compared}）`)
})

test("dictionary self-completeness: every inventory entry has a produced file", () => {
    const missing = inventory.entries
        .filter(entry => !fs.existsSync(path.join(dictRoot, `${entry.tableName}.json`)))
        .map(entry => entry.tableName)
    assert.deepEqual(missing, [])
    assert.ok(inventory.entries.length >= 410, "inventory 规模异常")
})

test("dictionary self-completeness: column counts match the client param1 ceiling", () => {
    const drift = []
    for (const entry of inventory.entries) {
        const dictionary = loadDictionary(entry.tableName)
        const hasUnparsed = dictionary.columns.some(column => column.parseRule === "unparsed-fragment")
        if (hasUnparsed) continue
        const withIndex = dictionary.columns.filter(column => column.index !== null)
        if (withIndex.length === 0) continue
        const maxIndex = Math.max(...withIndex.map(column => column.index))
        if (maxIndex > dictionary.authority.clientMaxColumn) {
            drift.push(`${entry.tableName}: col ${maxIndex} > client max ${dictionary.authority.clientMaxColumn}`)
        }
    }
    assert.deepEqual(drift.slice(0, 5), [], "列号越过客户端读取上界（解析错误）")
})

test("generator output is idempotent (byte-stable rerun)", { timeout: 240_000 }, t => {
    const { spawnSync } = require("node:child_process")
    const { createHash } = require("node:crypto")
    const { missingGeneratorInputs } = require("./master-dictionary/generate.cjs")
    // 缺输入时生成器逐表往 stderr 写 FAIL 并以 1 退出——此前 stderr 被丢弃、产物
    // 未变即通过，守卫在 CI 与 .worktrees/ 下形同虚设。输入不齐时显式跳过。
    // 输入位置只写在生成器里（读取仓库外内容源是生成器的职责）：本文件不得出现
    // 外部数据路径，否则触发 select-tests 的 R-19 守卫。
    const missingInputs = missingGeneratorInputs()
    if (missingInputs.length > 0) {
        return t.skip(`dictionary generator inputs unavailable: ${missingInputs.map(input => path.basename(input)).join(", ")}`)
    }
    // 逐文件哈希目录下全部产物（而非只比对 4 份抽样）：任何一份重跑不稳定、
    // 多出或丢失产出文件都会被捕获
    const snapshotOutputs = () => Object.fromEntries(
        fs.readdirSync(dictRoot).filter(name => name.endsWith(".json")).sort()
            .map(name => [name, createHash("sha256")
                .update(fs.readFileSync(path.join(dictRoot, name))).digest("hex")]),
    )
    const before = snapshotOutputs()
    const run = spawnSync(process.execPath, [path.join(projectRoot, "tools/master-dictionary/generate.cjs")], {
        env: process.env, encoding: "utf8",
    })
    assert.equal(run.status, 0, run.stderr)
    assert.doesNotMatch(run.stderr, /^FAIL /m, `generator reported per-table failures:\n${run.stderr}`)
    assert.equal(
        Number(/generated (\d+) dictionaries/.exec(run.stdout)?.[1]),
        inventory.entries.length,
        "generator must cover every inventory entry",
    )
    assert.deepEqual(snapshotOutputs(), before, "重跑产物不稳定")
})
