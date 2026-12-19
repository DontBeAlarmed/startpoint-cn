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

// 任何层级都不是列语义的通用键；id 只在顶层（行主键镜像）豁免，嵌套的 id 是携带字段
const NON_DATA_KEY = /^(id|player_id|version|_comment)$/
// 别名的分类标记：不指向字典列
const CLASS_MARKERS = new Set(["__server-only__", "__server-derived__", "__cross-table__"])

// 键路径的最后一段
function lastKeyPathSegment(keyPath) {
    return keyPath.slice(keyPath.lastIndexOf(".") + 1)
}

// 别名的全部目标列：字符串是一个目标，数组是多个（服务端把 N 个同构槽位
// 归一化成数组键时，如 rewards[].kind ↔ reward1_kind … reward6_kind）
function aliasTargets(aliased) {
    return Array.isArray(aliased) ? aliased : [aliased]
}

// 键集合与路径的收集在生成器里（indexBundle），与字典状态标记共用同一实现
const { indexBundle } = require("./master-dictionary/generate.cjs")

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
        // 第三批：其余不受该缺口影响的内置资产表（别名逐键按 Values 构造器原文
        // 核对列号；只带行键的表一并列出，新增携带字段时审计会报出来）
        "ability", "ability_soul", "bond_token_exchange", "boss_coin_shop", "box_gacha",
        "box_reward", "carnival_event_total_score_reward", "character", "character_election",
        "character_level", "clear_reward", "encyclopedia",
        "equipment_gacha_movie_probability", "event_item_shop", "ex_ability", "ex_boost",
        "ex_status", "general_shop", "growth_fund", "hard_multi_event", "leader_ability",
        "level_required_mana_node", "mana_board2_open_condition", "mana_board",
        "mana_node_awake", "mana_shop", "pass_card_event", "pass_card_reward",
        "periodic_reward", "periodic_reward_point", "player_history",
        "player_history_card_background", "player_history_challenge_single_boss",
        "player_history_topic", "raid_event", "raid_event_overall_reward",
        "ranking_event_ranking_reward", "rare_score_reward", "reward_campaign",
        "reward_element_map", "rush_event_quest_folder", "rush_event_ranking_reward",
        "score_attack_border_reward", "shop_cost_item_schedule",
        "solo_time_attack_clear_time_reward", "special_exchange_campaign",
        "special_exchange_campaign_character", "special_exchange_campaign_equipment",
        "special_pack_shop", "stamina_campaign", "star_crumb_exchange",
        "star_crumb_exchange_cost", "star_grain_shop", "stars_gacha_campaign",
        "story_join_character", "treasure_shop",
    ]
    for (const serverTable of audited) {
        const bundlePath = path.join(projectRoot, "assets", `${serverTable}.json`)
        if (!fs.existsSync(bundlePath)) continue
        const dictionary = loadDictionary(serverTable)
        const dictionaryNames = new Set(dictionary.columns.map(column => column.name))
        const bundle = indexBundle(JSON.parse(fs.readFileSync(bundlePath, "utf8")), serverTable)
        const dataKeyPaths = [...bundle.paths]
            .filter(keyPath => !(
                bundle.topPaths.has(keyPath) && NON_DATA_KEY.test(lastKeyPathSegment(keyPath))
            ))
            .sort()
        const aliases = bundleKeyAliases[serverTable] ?? {}
        const missing = []
        for (const keyPath of dataKeyPaths) {
            const key = lastKeyPathSegment(keyPath)
            const snake = key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase()
            // 路径别名优先（rewards[].id），其次裸键名别名
            const aliased = aliases[keyPath] ?? aliases[key]
            const known = dictionaryNames.has(snake) || dictionaryNames.has(key)
                || (aliased !== undefined && (
                    CLASS_MARKERS.has(aliased)
                    || aliasTargets(aliased).every(target => dictionaryNames.has(target))
                ))
            if (!known) missing.push(keyPath)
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

// 超时与所属分组的单测预算一致（60 秒）：输入齐备时两趟生成实测约 3 秒，
// 卡死时应由 node:test 在预算内报超时，而不是等运行器硬杀
test("generator output is idempotent (byte-stable rerun)", { timeout: 60_000 }, t => {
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
