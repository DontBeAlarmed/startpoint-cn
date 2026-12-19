"use strict"

const fs = require("node:fs")
const path = require("node:path")
const { isDeepStrictEqual } = require("node:util")

const {
    canonicalizeBehavior,
    createBehaviorSummary,
    hasExactFields,
    isPlainObject,
    sortedOwnKeys,
    validMetric,
} = require("./mission_engine_focused_report.cjs")

const SINGLE_BATTLE_REPORT_VERSION = 1
const SINGLE_BATTLE_FIXED_TIME = "2025-01-01T12:00:00.000Z"
const REPORT_FIELDS = Object.freeze(["fixedTime", "scenarios", "version"])
const SCENARIO_FIELDS = Object.freeze(["behavior", "behaviorSha256", "sql"])
const SQL_FIELDS = Object.freeze([
    "byTable",
    "selectStatements",
    "statements",
    "transactionStatements",
    "writeStatements",
])
const TABLE_FIELDS = Object.freeze(["reads", "statements", "writes"])
const STRUCTURAL_SQL_FIELDS = Object.freeze([
    "statements",
    "selectStatements",
    "writeStatements",
    "transactionStatements",
])

// R-G03 具名语义 SQL 增长例外（快照 8004b97f 再准入后）：
// ① c572a452 开局加成·冻结队伍快照——/start 把队伍（编队、角色、玛纳板、羁绊证、
//    装备）冻结进 active quest，结算按快照评估开局加成：凡经过 start 的场景各
//    +5 个 SELECT（players_parties 首次被读，其余四表各 +1 读）；
// ② 7d66d096（R-G01）玛纳入账改走钱包容量：含玛纳入账的持久化各 +1 players 读
//    （finish_repeat_clear）。
// ③ c8d5d69b 极时试炼结算契约：finish 响应新增 solo_time_attack_event（非该类
//    关卡为 null，客户端按 Option 解析）——行为哈希随之变化，不涉及 SQL。
// 额度是相对当前入库快照的增长上限；超出仍必须拒绝。
const PARTY_SNAPSHOT_SCENARIOS = Object.freeze([
    "start_normal",
    "abort_entry_item_refund_once",
    "finish_first_clear_s_plus",
    "finish_late_transaction_rollback",
    "finish_rank_up",
    "finish_repeat_clear",
])
const PARTY_SNAPSHOT_GROWTH_TABLES = Object.freeze([
    "players_characters",
    "players_characters_bond_tokens",
    "players_characters_mana_nodes",
    "players_equipment",
])
function buildNamedSqlGrowth() {
    const growth = {
        // R-G02
        "abort_entry_item_refund_once.statements": 2,
        "abort_entry_item_refund_once.selectStatements": 2,
        "abort_entry_item_refund_once.byTable.players.reads": 2,
        "abort_entry_item_refund_once.byTable.players.statements": 2,
    }
    const grant = (key, amount) => {
        growth[key] = (growth[key] ?? 0) + amount
    }
    for (const scenario of PARTY_SNAPSHOT_SCENARIOS) {
        grant(`${scenario}.statements`, 5)
        grant(`${scenario}.selectStatements`, 5)
        for (const table of [...PARTY_SNAPSHOT_GROWTH_TABLES, "players_parties"]) {
            grant(`${scenario}.byTable.${table}.reads`, 1)
            grant(`${scenario}.byTable.${table}.statements`, 1)
        }
    }
    grant("finish_repeat_clear.statements", 1)
    grant("finish_repeat_clear.selectStatements", 1)
    grant("finish_repeat_clear.byTable.players.reads", 1)
    grant("finish_repeat_clear.byTable.players.statements", 1)
    return Object.freeze(growth)
}
const NAMED_SQL_GROWTH = buildNamedSqlGrowth()

function canonicalizeSql(sql) {
    if (!isPlainObject(sql) || !hasExactFields(sql, SQL_FIELDS)) {
        throw new TypeError("SQL metrics must use the checked baseline schema")
    }
    for (const field of SQL_FIELDS.filter(field => field !== "byTable")) {
        if (!validMetric(sql[field])) throw new TypeError(`SQL metric ${field} is invalid`)
    }
    if (sql.statements !== sql.selectStatements
        + sql.writeStatements
        + sql.transactionStatements) {
        throw new TypeError("SQL statement totals are inconsistent")
    }
    if (!isPlainObject(sql.byTable)) throw new TypeError("SQL byTable must be a plain object")
    const nonTransactionStatements = sql.selectStatements + sql.writeStatements
    const tableMetricLimits = {
        statements: nonTransactionStatements,
        reads: nonTransactionStatements,
        writes: sql.writeStatements,
    }
    let byTableWriteStatements = 0
    const byTable = Object.fromEntries(sortedOwnKeys(sql.byTable).map(table => {
        if (!/^[a-z_][a-z0-9_]*$/.test(table)) throw new TypeError(`invalid SQL table ${table}`)
        const metrics = sql.byTable[table]
        if (!isPlainObject(metrics) || !hasExactFields(metrics, TABLE_FIELDS)) {
            throw new TypeError(`SQL table ${table} uses an invalid schema`)
        }
        for (const field of TABLE_FIELDS) {
            if (!validMetric(metrics[field])) {
                throw new TypeError(`SQL table ${table} metric ${field} is invalid`)
            }
            if (metrics[field] > tableMetricLimits[field]) {
                throw new TypeError(`SQL table ${table} metric ${field} exceeds its summary`)
            }
        }
        if (metrics.statements < Math.max(metrics.reads, metrics.writes)
            || metrics.statements > metrics.reads + metrics.writes) {
            throw new TypeError(`SQL table ${table} statement totals are inconsistent`)
        }
        if (metrics.writes > sql.writeStatements - byTableWriteStatements) {
            throw new TypeError("SQL byTable write totals are inconsistent")
        }
        byTableWriteStatements += metrics.writes
        return [table, {
            statements: metrics.statements,
            reads: metrics.reads,
            writes: metrics.writes,
        }]
    }))
    if (byTableWriteStatements !== sql.writeStatements) {
        throw new TypeError("SQL byTable write totals are inconsistent")
    }
    return {
        statements: sql.statements,
        selectStatements: sql.selectStatements,
        writeStatements: sql.writeStatements,
        transactionStatements: sql.transactionStatements,
        byTable,
    }
}

function createSingleBattleReport(scenarios) {
    if (!isPlainObject(scenarios) || sortedOwnKeys(scenarios).length === 0) {
        throw new TypeError("single battle scenarios must be a non-empty plain object")
    }
    return {
        version: SINGLE_BATTLE_REPORT_VERSION,
        fixedTime: SINGLE_BATTLE_FIXED_TIME,
        scenarios: Object.fromEntries(sortedOwnKeys(scenarios).map(name => {
            const scenario = scenarios[name]
            if (!isPlainObject(scenario)) throw new TypeError(`scenario ${name} must be an object`)
            const behaviorSummary = createBehaviorSummary(scenario.behavior)
            return [name, {
                behavior: behaviorSummary.behavior,
                behaviorSha256: behaviorSummary.behaviorSha256,
                sql: canonicalizeSql(scenario.sql),
            }]
        })),
    }
}

function inspectReport(report, source) {
    const failures = []
    if (!isPlainObject(report)) {
        failures.push(`${source} report must be a plain object`)
        return { failures, scenarios: null }
    }
    if (!hasExactFields(report, REPORT_FIELDS)) failures.push(`${source} report fields differ`)
    if (report.version !== SINGLE_BATTLE_REPORT_VERSION) failures.push(`${source} version differs`)
    if (report.fixedTime !== SINGLE_BATTLE_FIXED_TIME) failures.push(`${source} fixedTime differs`)
    if (!isPlainObject(report.scenarios) || sortedOwnKeys(report.scenarios).length === 0) {
        failures.push(`${source} scenarios must be a non-empty plain object`)
        return { failures, scenarios: null }
    }
    return { failures, scenarios: report.scenarios }
}

function inspectScenario(name, scenario, source) {
    const failures = []
    if (!isPlainObject(scenario) || !hasExactFields(scenario, SCENARIO_FIELDS)) {
        failures.push(`${source}.${name} fields differ`)
        return { failures, canonical: null }
    }
    try {
        const behavior = canonicalizeBehavior(scenario.behavior)
        const summary = createBehaviorSummary(behavior)
        if (scenario.behaviorSha256 !== summary.behaviorSha256) {
            failures.push(`${source}.${name} behavior hash differs from payload`)
        }
        const sql = canonicalizeSql(scenario.sql)
        return {
            failures,
            canonical: { behavior, behaviorSha256: summary.behaviorSha256, sql },
        }
    } catch (error) {
        failures.push(`${source}.${name} is invalid: ${error.message}`)
        return { failures, canonical: null }
    }
}

function migrateSnapshotStaminaTimeSemantics(value) {
    if (Array.isArray(value)) return value.map(migrateSnapshotStaminaTimeSemantics)
    if (value === null || typeof value !== "object") return value
    return Object.fromEntries(Object.entries(value).map(([key, nested]) => {
        if (key === "staminaHealTime") {
            if (nested === "fixture-stamina-time") return [key, "fixed-fixture-time"]
            if (nested === "start-request-time" || nested === "rank-up-settlement-time") {
                return [key, "within-request-window"]
            }
        }
        if (key === "stamina_heal_time"
            && [
                "fixture-stamina-time",
                "start-request-time",
                "rank-up-settlement-time",
            ].includes(nested)) {
            return [key, "matches-database-virtual-time"]
        }
        return [key, migrateSnapshotStaminaTimeSemantics(nested)]
    }))
}

function evaluateSingleBattleAdmission(current, snapshot, {
    allowSqlReduction = false,
    allowTimeSemanticsMigration = false,
    allowBehaviorChange = false,
} = {}) {
    const currentReport = inspectReport(current, "current")
    const snapshotReport = inspectReport(snapshot, "snapshot")
    const failures = [...currentReport.failures, ...snapshotReport.failures]
    if (!currentReport.scenarios || !snapshotReport.scenarios) {
        return { admitted: false, failures }
    }
    const currentNames = sortedOwnKeys(currentReport.scenarios)
    const snapshotNames = sortedOwnKeys(snapshotReport.scenarios)
    if (!isDeepStrictEqual(currentNames, snapshotNames)) failures.push("scenario set differs")
    for (const name of new Set([...currentNames, ...snapshotNames])) {
        if (!Object.hasOwn(currentReport.scenarios, name)
            || !Object.hasOwn(snapshotReport.scenarios, name)) continue
        const currentScenario = inspectScenario(name, currentReport.scenarios[name], "current")
        const snapshotScenario = inspectScenario(name, snapshotReport.scenarios[name], "snapshot")
        failures.push(...currentScenario.failures, ...snapshotScenario.failures)
        if (!currentScenario.canonical || !snapshotScenario.canonical) continue
        let snapshotBehavior = {
            behavior: snapshotScenario.canonical.behavior,
            behaviorSha256: snapshotScenario.canonical.behaviorSha256,
        }
        if (allowTimeSemanticsMigration) {
            const migratedBehavior = migrateSnapshotStaminaTimeSemantics(
                snapshotScenario.canonical.behavior,
            )
            snapshotBehavior = createBehaviorSummary(migratedBehavior)
        }
        if (!allowBehaviorChange && !isDeepStrictEqual(
            {
                behavior: currentScenario.canonical.behavior,
                behaviorSha256: currentScenario.canonical.behaviorSha256,
            },
            snapshotBehavior,
        )) {
            failures.push(`${name} behavior differs`)
        }
        // R-G02 具名语义 SQL 增长例外（快照 2026-10-17 入库后，abort 路径 +2 players 读）：
        // ① R-03（f8da57a5/574a40ab）经济幂等预处理的会话解析 → resolvePlayerIdSync 各 +1 读；
        // ② R-07（f54fbd35）abort 响应投影退还后状态 +1 读。
        // 两处均为有意的语义变更，基线快照当时未随再准入。例外按键+额度放行
        // （增长 ≤ 额度），其余场景零增长仍必须拒绝。
        const allowsSqlGrowth = (key, growth) => (NAMED_SQL_GROWTH[key] ?? 0) >= growth
        const allowsNewSqlTable = (scenarioName, table) =>
            PARTY_SNAPSHOT_SCENARIOS.includes(scenarioName) && table === "players_parties"
        if (allowSqlReduction) {
            for (const field of STRUCTURAL_SQL_FIELDS) {
                if (currentScenario.canonical.sql[field] > snapshotScenario.canonical.sql[field]) {
                    const growth = currentScenario.canonical.sql[field] - snapshotScenario.canonical.sql[field]
                    if (!allowsSqlGrowth(`${name}.${field}`, growth)) {
                        failures.push(`${name}.${field} structural SQL regression`)
                    }
                }
            }
            const currentTables = currentScenario.canonical.sql.byTable
            const snapshotTables = snapshotScenario.canonical.sql.byTable
            for (const table of sortedOwnKeys(currentTables)) {
                if (!Object.hasOwn(snapshotTables, table) && !allowsNewSqlTable(name, table)) {
                    failures.push(`${name}.byTable.${table} is a new SQL table`)
                    continue
                }
                for (const field of TABLE_FIELDS) {
                    const previous = snapshotTables[table]?.[field] ?? 0
                    if (currentTables[table][field] > previous) {
                        const growth = currentTables[table][field] - previous
                        if (!allowsSqlGrowth(`${name}.byTable.${table}.${field}`, growth)) {
                            failures.push(`${name}.byTable.${table}.${field} structural SQL regression`)
                        }
                    }
                }
            }
        } else if (!isDeepStrictEqual(
            currentScenario.canonical.sql,
            snapshotScenario.canonical.sql,
        )) {
            failures.push(`${name} SQL differs`)
        }
    }
    return { admitted: failures.length === 0, failures }
}

function writeAdmittedSnapshot(report, snapshotPath, {
    allowBehaviorChange = false,
    renameSync = fs.renameSync,
} = {}) {
    const snapshot = JSON.parse(fs.readFileSync(snapshotPath, "utf8"))
    const admission = evaluateSingleBattleAdmission(
        report,
        snapshot,
        {
            allowSqlReduction: true,
            allowTimeSemanticsMigration: true,
            allowBehaviorChange,
        },
    )
    if (!admission.admitted) {
        throw new Error(`Single battle snapshot admission failed:\n${admission.failures.join("\n")}`)
    }
    const targetDirectory = path.dirname(snapshotPath)
    const temporaryPath = path.join(
        targetDirectory,
        `.${path.basename(snapshotPath)}.${process.pid}.tmp`,
    )
    try {
        fs.writeFileSync(temporaryPath, `${JSON.stringify(report, null, 2)}\n`, {
            encoding: "utf8",
            flag: "wx",
        })
        renameSync(temporaryPath, snapshotPath)
    } finally {
        try { fs.unlinkSync(temporaryPath) } catch { /* renamed or never created */ }
    }
}

module.exports = {
    SINGLE_BATTLE_FIXED_TIME,
    SINGLE_BATTLE_REPORT_VERSION,
    createSingleBattleReport,
    evaluateSingleBattleAdmission,
    writeAdmittedSnapshot,
}
