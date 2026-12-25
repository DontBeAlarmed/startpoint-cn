#!/usr/bin/env node
"use strict"

// 全表列语义字典生成器：解析客户端 generated/*Values.as 构造器的逐列解析表达式，
// 结合 wf-assets-cn 解码视图的逐列抽样统计与服务端 bundle 字段对照，产出
// docs/master-dictionary/<tableName>.json。确定性输出（无时间戳/无路径绝对值），
// 重跑幂等。解析不出的构造形态如实标 unparsed-fragment，不猜。

const fs = require("node:fs")
const path = require("node:path")

const PROJECT_ROOT = path.resolve(__dirname, "../..")
const CLIENT_ROOT = path.resolve(PROJECT_ROOT, "../wf-cn-client-as3-20261014")
const GENERATED = path.join(CLIENT_ROOT, "scripts/pinball/master/generated")
const ASSETS_CN = path.resolve(PROJECT_ROOT, "../wf-assets-cn/orderedmap")
const DOCS_DIR = path.join(PROJECT_ROOT, "docs/master-dictionary")
const SERVER_SRC_ROOT = path.join(PROJECT_ROOT, "src")

const MAX_SAMPLE_ROWS = 2000

// bundle-key-aliases.json：服务端 bundle 键 → 字典列名（与 master_dictionary.test.cjs
// 的审计共用同一份表）。服务端以别名携带某列时，bundle 里搜不到列名/驼峰名。
// 该表是受版本控制的生成输入：缺失或损坏必须让生成失败，不得静默按空表处理
//（否则别名列会被误标 client-only 而无人察觉）。
function loadBundleKeyAliases() {
    let parsed
    try {
        parsed = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "tools/master-dictionary/bundle-key-aliases.json"), "utf8"))
    } catch (error) {
        throw new Error(`bundle-key-aliases.json is unreadable: ${error.message}`)
    }
    const isPlainObject = value => value !== null && typeof value === "object" && !Array.isArray(value)
    // 别名目标：一个列名，或多个列名（服务端把 N 个同构槽位归一化成数组键）
    const isAliasTarget = value => typeof value === "string"
        || (Array.isArray(value) && value.length > 0 && value.every(name => typeof name === "string"))
    if (!isPlainObject(parsed)
        || !Object.values(parsed).every(table => isPlainObject(table) && Object.values(table).every(isAliasTarget))) {
        throw new Error("bundle-key-aliases.json is malformed: expected { table: { bundleKey: columnName | [columnName, …] } }")
    }
    return parsed
}
const BUNDLE_KEY_ALIASES = loadBundleKeyAliases()

// ---------- Values.as 解析 ----------

function toCamelCase(snake) {
    return snake.replace(/_([a-z0-9])/g, (_, ch) => ch.toUpperCase())
}

function parseValuesClass(filePath) {
    const source = fs.readFileSync(filePath, "utf8")
    const lines = source.split("\n")

    const declarations = []
    for (let i = 0; i < lines.length; i++) {
        const match = /^(\s*)public var ([A-Za-z0-9_]+)(?::([A-Za-z0-9_.<>]+))?;/.exec(lines[i])
        if (match) {
            declarations.push({ name: match[2], as3Type: match[3] ?? null, line: i + 1 })
        }
    }

    const constructorStart = lines.findIndex(line => line.includes("public function "))
    const body = lines.slice(constructorStart).join("\n")

    // 客户端读取的最高列号（param1[N] 全集）
    const columnIndexHits = [...body.matchAll(/param1\[(\d+)\]/g)].map(m => Number(m[1]))
    const clientMaxColumn = columnIndexHits.length > 0 ? Math.max(...columnIndexHits) : -1

    const columns = []
    for (const declaration of declarations) {
        const { name } = declaration
        // 直接列绑定：name = <expr involving param1[N]>
        const direct = new RegExp(
            `${name} = ([^;]{0,220}param1\\[(\\d+)\\][^;]{0,220});`,
        ).exec(body)
        // Option 单列：_locX_ = param1[N]; ... name = _locX_ == "(None)" ? ...（间接）
        let index = null
        let rule = null
        if (direct) {
            index = Number(direct[2])
            rule = classifyExpression(direct[1])
        } else {
            // 间接绑定：定位对 name 的赋值表达式（含 _locN_ 局部），再追该局部
            // 最近的 param1 来源——局部变量在构造器中被复用，必须取字段赋值
            // 位置**之前**最近的一次（haxe 生成代码同名局部串用）
            const assign = new RegExp(`${name} = ([^;]{0,400});`).exec(body)
            if (assign) {
                rule = classifyExpression(assign[1])
                const localMatch = /(_loc\d+_)/.exec(assign[1])
                if (localMatch) {
                    const local = localMatch[1]
                    const assignPos = body.indexOf(assign[0])
                    const before = body.slice(0, assignPos)
                    const localDefs = [...before.matchAll(
                        new RegExp(`${local}\\s*(:[A-Za-z]+)?\\s*=[^;]{0,100}?param1\\[(\\d+)\\]`, 'g'),
                    )]
                    if (localDefs.length > 0) index = Number(localDefs[localDefs.length - 1][2])
                    rule = rule ?? "composite"
                }
            }
        }
        if (index === null) {
            // 枚举判别列（if(_locX_ == "2") … Kind.BossBattle(param1[13],…) 形态）：
            // 列号取该字段赋值块内出现的最小 param1 索引
            const block = findAssignmentBlock(body, name)
            if (block !== null) {
                const hits = [...block.matchAll(/param1\[(\d+)\]/g)].map(m => Number(m[1]))
                if (hits.length > 0) index = Math.min(...hits)
                rule = rule ?? "enum-ref-or-composite"
            }
        }
        columns.push({
            name,
            as3Type: declaration.as3Type,
            line: declaration.line,
            index,
            parseRule: rule ?? (index === null ? "unparsed-fragment" : "composite"),
        })
    }

    const enumRefs = [...new Set([...body.matchAll(/QuestReferenceIdKind|([A-Za-z]+Kind)\./g)]
        .map(m => m[1]).filter(Boolean))]
    // 结构字面量绑定的列追加在具名字段之后；与具名字段同名的不再重复收录
    const typedNames = new Set(columns.map(column => column.name))
    const literalColumns = parseStructureLiterals(lines, constructorStart)
        .filter(column => !typedNames.has(column.name))
    return {
        columns: [...columns, ...literalColumns],
        clientMaxColumn,
        enumRefs,
        raw: { classLines: lines.length },
    }
}

// 静态函数区段（parseAtN 逐列解析器）：名字、声明返回类型、起止行
function staticFunctionRegions(lines, constructorStart) {
    const regions = []
    for (let i = constructorStart; i < lines.length; i++) {
        const match = /^\s*public static function ([A-Za-z0-9_]+)\(param1:Array\)\s*(?::\s*([A-Za-z0-9_.<>]+))?\s*\{?\s*$/.exec(lines[i])
        if (!match) continue
        let depth = 0
        let opened = false
        let end = i
        for (let j = i; j < lines.length; j++) {
            for (const ch of lines[j]) {
                if (ch === "{") { depth += 1; opened = true } else if (ch === "}") depth -= 1
            }
            if (opened && depth === 0) { end = j; break }
        }
        regions.push({ name: match[1], ret: match[2] ?? null, start: i, end })
        i = end
    }
    return regions
}

// 字面量路径的次序：真正的键路径在前（以函数名为根的兜底路径在后），浅的在前，再按字典序
function compareLiteralPaths(left, right) {
    const synthetic = /^parseAt\d+\./
    const rank = value => (synthetic.test(value) ? 1 : 0)
    if (rank(left) !== rank(right)) return rank(left) - rank(right)
    const depth = left.split(".").length - right.split(".").length
    if (depth !== 0) return depth
    return left < right ? -1 : left > right ? 1 : 0
}

// 结构字面量列的解析规则以静态函数声明的返回类型为准（函数体多语句，逐句分类会误判）；
// 返回类型是 Object 或未声明时才看函数体
function literalParseRule(returnType, bodyText) {
    if (returnType === null || returnType === "Object") return classifyExpression(bodyText) ?? "composite"
    if (returnType === "Array") return "array"
    if (returnType === "Number") return "float"
    if (returnType === "int" || returnType === "uint") return "int"
    if (returnType === "Boolean") return "bool"
    if (returnType === "String") return "string"
    if (returnType === "Option") return classifyExpression(bodyText) ?? "option-string"
    return "composite"
}

// 结构字面量绑定的列：`"key": <Class>.parseAtN(param1)`。客户端的动态记录与枚举载荷
// 走这种写法，键名与列号都是客户端原文，这里不做任何推断。列名规则：
// - 构造器里的字面量键是行级列，名字即键名；
// - 静态 parseAtP 里的字面量键是 P 所在列的子列，名字为 <P 的名字>.<键名>
//   （P 未被任何字面量键引用时以 parseAtP 为根）；
// - 同一键名绑到多个列号时追加 @列号（amount@8、amount@14）。
function parseStructureLiterals(lines, constructorStart) {
    const regions = staticFunctionRegions(lines, constructorStart)
    const byName = new Map(regions.map(region => [region.name, region]))
    const enclosing = line => {
        const region = regions.find(item => line >= item.start && line <= item.end)
        return region === undefined ? null : region.name
    }

    const entries = []
    const literal = /"([a-z_0-9]+)"\s*:\s*[A-Za-z0-9_]+\.parseAt(\d+)\(param1\)/g
    for (let i = constructorStart; i < lines.length; i++) {
        for (const match of lines[i].matchAll(literal)) {
            entries.push({ key: match[1], target: `parseAt${match[2]}`, enclosing: enclosing(i) })
        }
    }

    // 路径传播（不动点）：构造器里的键是根路径；静态函数里的键挂在"引用该函数的键"之下
    const pathsByStatic = new Map()
    const addPath = (target, keyPath) => {
        const paths = pathsByStatic.get(target) ?? new Set()
        if (paths.has(keyPath)) return false
        paths.add(keyPath)
        pathsByStatic.set(target, paths)
        return true
    }
    let changed = true
    while (changed) {
        changed = false
        for (const entry of entries) {
            if (entry.enclosing === null) {
                changed = addPath(entry.target, entry.key) || changed
                continue
            }
            for (const parent of pathsByStatic.get(entry.enclosing) ?? []) {
                changed = addPath(entry.target, `${parent}.${entry.key}`) || changed
            }
        }
    }
    // 没被任何字面量键引用的静态函数（由具名字段的代码直接调用）：以函数名为根
    for (const entry of entries) {
        if (entry.enclosing !== null && (pathsByStatic.get(entry.enclosing) ?? new Set()).size === 0) {
            addPath(entry.target, `${entry.enclosing}.${entry.key}`)
        }
    }

    const columns = [...pathsByStatic]
        .map(([target, paths]) => {
            const sorted = [...paths].sort(compareLiteralPaths)
            const region = byName.get(target)
            return {
                index: Number(target.slice("parseAt".length)),
                name: sorted[0],
                paths: sorted,
                as3Type: region?.ret ?? null,
                parseRule: region === undefined
                    ? "composite"
                    : literalParseRule(region.ret, lines.slice(region.start, region.end + 1).join("\n")),
                binding: "structure-literal",
            }
        })
        .sort((left, right) => left.index - right.index || compareLiteralPaths(left.name, right.name))

    // 同名多列：追加 @列号
    const nameCounts = new Map()
    for (const column of columns) nameCounts.set(column.name, (nameCounts.get(column.name) ?? 0) + 1)
    for (const column of columns) {
        if (nameCounts.get(column.name) > 1) column.name = `${column.name}@${column.index}`
    }
    return columns
}

function classifyExpression(expr) {
    if (expr.includes("Option.None") || expr.includes("Option.Some")) {
        if (expr.includes("parseInt")) return "option-int"
        if (expr.includes("parseFloat")) return "option-float"
        if (expr.includes(".split(")) return "option-array"
        return "option-string"
    }
    if (expr.includes("Std.parseFloat")) return "float"
    if (expr.includes("Std.parseInt") || /\bint\(/.test(expr)) return "int"
    if (expr.includes(".split(")) return "array"
    if (expr.includes('== "true"') || expr.includes('== "false"')) return "bool"
    if (/^param1\[\d+\]$/.test(expr.trim())) return "string"
    if (/param1\[\d+\]/.test(expr)) return "composite"
    return null
}

function findAssignmentBlock(body, fieldName) {
    // 粗粒度：从 "fieldName = " 或 "var … fieldName" 起，截到下一个 public var / return
    const start = body.indexOf(`${fieldName} = `)
    if (start === -1) return null
    const next = body.indexOf("public var", start)
    return body.slice(start, next === -1 ? start + 4000 : next)
}

// ---------- wf-assets-cn 抽样 ----------

function collectRows(node, depth, expectedDepth, rows) {
    if (Array.isArray(node)) {
        if (depth === expectedDepth) {
            for (const row of node) {
                if (Array.isArray(row)) rows.push(row)
            }
        } else if (depth < expectedDepth + 2) {
            for (const row of node) collectRows(row, depth + 1, expectedDepth, rows)
        }
        return
    }
    if (node !== null && typeof node === "object") {
        for (const value of Object.values(node)) collectRows(value, depth + 1, expectedDepth, rows)
    }
}

function sampleColumns(source, nestingDepth) {
    if (source.wfAssetsCnStatus !== "decoded") return null
    let parsed
    try {
        parsed = JSON.parse(fs.readFileSync(path.join(ASSETS_CN, source.wfAssetsCn.replace(/^orderedmap\//, "")), "utf8"))
    } catch {
        return null
    }
    const rows = []
    collectRows(parsed, 0, nestingDepth, rows)
    if (rows.length === 0) return null
    const sample = rows.slice(0, MAX_SAMPLE_ROWS)
    const width = Math.max(...sample.map(row => row.length))
    const stats = []
    for (let i = 0; i < width; i++) {
        let present = 0
        let noneMarker = 0
        const intValues = { min: null, max: null }
        const distinct = new Set()
        for (const row of sample) {
            const value = row[i]
            if (value === undefined) continue
            present++
            const text = String(value)
            if (text === "(None)" || text === "") noneMarker++
            distinct.add(text)
            const numeric = Number(text)
            if (text !== "" && Number.isFinite(numeric)) {
                if (intValues.min === null || numeric < intValues.min) intValues.min = numeric
                if (intValues.max === null || numeric > intValues.max) intValues.max = numeric
            }
        }
        stats.push({
            index: i,
            sampledRows: sample.length,
            present,
            noneOrEmpty: noneMarker,
            alwaysEmpty: present > 0 && noneMarker === present,
            distinctCount: distinct.size,
            ...(intValues.min !== null ? { intMin: intValues.min, intMax: intValues.max } : {}),
        })
    }
    return { rowsTotal: rows.length, rowsSampled: sample.length, width, stats }
}

// ---------- 服务端对照 ----------

// 行主键：纯数字，或数字用下划线拼成的复合键（如无限演武档位表的 "1_101"）
const ROW_KEY = /^\d+(?:_\d+)*$/

// 键路径：段之间以 . 相连，数组段记作 []（rewards[].amount、userCost.amount、[].id）
function joinKeyPath(segments, key) {
    let out = ""
    for (const segment of segments) {
        out += segment === "[]" ? "[]" : `${out === "" ? "" : "."}${segment}`
    }
    return out === "" ? key : `${out}.${key}`
}

// 服务端 bundle 的键集合（生成器与完备性审计共用同一实现）：
// - keys：全部裸键名（行主键除外，任何深度）
// - paths：键路径（段之间以 . 相连）——数组段记作 []，行主键段不记（行键 map 对列
//   语义是透明的）。路径区分同名的嵌套键：rewards[].id 与 costs[].id 是不同的列族。
// - topPaths：其中直接挂在 bundle 根对象上的路径。顶层的 id 是行主键镜像，
//   嵌套在奖励条目里的 id 是携带字段，审计时区别对待。
function collectBundleKeys(value, keys, paths, topPaths, stringRowKey, depth = 0, segments = [], isTop = true) {
    if (depth > 6 || value === null || typeof value !== "object") return
    if (Array.isArray(value)) {
        for (const item of value) {
            collectBundleKeys(item, keys, paths, topPaths, stringRowKey, depth + 1, [...segments, "[]"], false)
        }
        return
    }
    const entries = Object.entries(value)
    const isRowKey = key => ROW_KEY.test(key) || (isTop && stringRowKey !== null && stringRowKey.test(key))
    const rowMap = entries.length > 0 && entries.every(([key]) => isRowKey(key))
    for (const [key, child] of entries) {
        const rowKey = isRowKey(key)
        if (!rowKey) {
            keys.add(key)
            const keyPath = joinKeyPath(segments, key)
            paths.add(keyPath)
            if (isTop) topPaths.add(keyPath)
        }
        collectBundleKeys(
            child, keys, paths, topPaths, stringRowKey, depth + 1,
            rowKey || rowMap ? segments : [...segments, key], false,
        )
    }
}

// 行主键不是纯数字的表（服务端以字符串 id 作行键）：只对 bundle 根对象的键生效
const STRING_ROW_KEY_PATTERNS = Object.freeze({
    "login_bonus.json": /^[a-z0-9_]+$/,
    "shop_cost_item_schedule.json": /^[a-z0-9_]+$/,
})

function indexBundle(bundle, tableName = null) {
    const index = { keys: new Set(), paths: new Set(), topPaths: new Set() }
    const pattern = tableName === null ? null : STRING_ROW_KEY_PATTERNS[`${tableName}.json`] ?? null
    collectBundleKeys(bundle, index.keys, index.paths, index.topPaths, pattern)
    return index
}

function serverConsumers(tableName) {
    // 只扫描 src/ 的表名引用（浅扫描，一次性）
    return SERVER_CONSUMERS.get(tableName) ?? []
}

const SERVER_CONSUMERS = new Map()
function buildServerConsumerIndex() {
    const queue = [SERVER_SRC_ROOT]
    const needle = `.json`
    while (queue.length > 0) {
        const dir = queue.shift()
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name)
            if (entry.isDirectory()) { queue.push(full); continue }
            if (!entry.name.endsWith(".ts")) continue
            const source = fs.readFileSync(full, "utf8")
            for (const match of source.matchAll(/"([a-z0-9_]+\.json)"/g)) {
                const table = match[1]
                if (!SERVER_CONSUMERS.has(table)) SERVER_CONSUMERS.set(table, [])
                SERVER_CONSUMERS.get(table).push(path.relative(PROJECT_ROOT, full).split(path.sep).join("/"))
            }
            void needle
        }
    }
    for (const [table, files] of SERVER_CONSUMERS) {
        SERVER_CONSUMERS.set(table, [...new Set(files)].sort())
    }
}

// ---------- 主流程 ----------

function buildEntry(inventoryEntry) {
    const valuesPath = path.join(CLIENT_ROOT, inventoryEntry.valuesClass)
    const parsed = parseValuesClass(valuesPath)

    const primary = inventoryEntry.sources[0]
    const nestingDepth = inferNestingDepth(primary.logicalPath, inventoryEntry.tableName)
    const sampling = sampleColumns(primary, nestingDepth)

    let bundle = null
    if (inventoryEntry.serverBundle.present) {
        try {
            bundle = indexBundle(
                JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "assets", `${inventoryEntry.tableName}.json`), "utf8")),
                inventoryEntry.tableName,
            )
        } catch { bundle = null }
    }
    const consumers = serverConsumers(`${inventoryEntry.tableName}.json`)
    const aliasTargets = BUNDLE_KEY_ALIASES[inventoryEntry.tableName] ?? {}
    // 别名键可以是裸键名，也可以是键路径（rewards[].id）
    const carried = aliasKey => bundle !== null && (bundle.keys.has(aliasKey) || bundle.paths.has(aliasKey))

    const columns = parsed.columns.map(column => {
        const stat = sampling?.stats.find(s => s.index === column.index) ?? null
        const camel = toCamelCase(column.name)
        const serverUsed = bundle !== null
            && (bundle.keys.has(column.name) || bundle.keys.has(camel)
                || Object.entries(aliasTargets).some(([key, target]) => (
                    (target === column.name
                        || (Array.isArray(target) && target.includes(column.name)))
                    && carried(key)
                )))
        let status
        if (column.index === null || column.index > parsed.clientMaxColumn) {
            status = column.index === null && column.parseRule === "unparsed-fragment"
                ? "unparsed-fragment"
                : "unknown-semantics"
        } else if (stat?.alwaysEmpty) {
            status = "always-empty"
        } else if (serverUsed) {
            status = "server-used"
        } else {
            status = "client-only"
        }
        return {
            index: column.index,
            name: column.name,
            as3Type: column.as3Type,
            parseRule: column.parseRule,
            // 结构字面量列：标出绑定方式与全部路径（同列可被多个键名引用）
            ...(column.binding === "structure-literal"
                ? { binding: column.binding, paths: column.paths }
                : {}),
            status,
            ...(stat !== null ? { sample: {
                distinctCount: stat.distinctCount,
                noneOrEmpty: stat.noneOrEmpty,
                ...(stat.intMin !== undefined ? { intMin: stat.intMin, intMax: stat.intMax } : {}),
            } } : {}),
        }
    })

    return {
        version: 1,
        table: inventoryEntry.tableName,
        domain: inventoryEntry.domain,
        authority: {
            valuesClass: `../wf-cn-client-as3-20261014/${inventoryEntry.valuesClass}`,
            clientMaxColumn: parsed.clientMaxColumn,
            dataRows: sampling?.rowsTotal ?? null,
        },
        sources: inventoryEntry.sources.map(source => ({
            logicalPath: source.logicalPath,
            wfAssetsCnStatus: source.wfAssetsCnStatus,
        })),
        serverBundle: inventoryEntry.serverBundle.present
            ? { present: true, consumers }
            : { present: false },
        enumRefs: parsed.enumRefs,
        columns,
    }
}

const NESTING_OVERRIDES = new Map([
    ["boss_battle_quest", 3], ["main_quest", 3], ["ex_quest", 3],
    ["character_quest", 1],
])

function inferNestingDepth(logicalPath, tableName) {
    if (NESTING_OVERRIDES.has(tableName)) return NESTING_OVERRIDES.get(tableName)
    void logicalPath
    return 2
}

function main() {
    buildServerConsumerIndex()
    const inventory = JSON.parse(fs.readFileSync(path.join(__dirname, "inventory.json"), "utf8"))
    fs.mkdirSync(DOCS_DIR, { recursive: true })

    const domains = new Map()
    let failed = 0
    for (const entry of inventory.entries) {
        try {
            const dictionary = buildEntry(entry)
            const outPath = path.join(DOCS_DIR, `${entry.tableName}.json`)
            fs.writeFileSync(outPath, `${JSON.stringify(dictionary, null, 2)}\n`)
            if (!domains.has(entry.domain)) domains.set(entry.domain, [])
            domains.get(entry.domain).push(entry.tableName)
        } catch (error) {
            failed++
            process.stderr.write(`FAIL ${entry.tableName}: ${error.message}\n`)
        }
    }
    const summary = [...domains.entries()]
        .map(([domain, tables]) => `${domain}:${tables.length}`)
        .join(" ")
    process.stdout.write(`generated ${[...domains.values()].reduce((n, t) => n + t.length, 0)} dictionaries\n${summary}\n`)
    // 任一表失败即非零退出：不完整的重跑不得被调用方当成成功
    if (failed > 0) process.exitCode = 1
}

/**
 * 缺失的生成器输入。输入位置（客户端 Values 源码树、CN 解码视图）只在本文件
 * 定义——读取仓库外内容源是生成器的职责；缺输入时 main 逐表写 FAIL 并以 1
 * 退出，调用方（幂等守卫）据此显式跳过而不是空过。
 */
function missingGeneratorInputs() {
    return [CLIENT_ROOT, ASSETS_CN].filter(input => !fs.existsSync(input))
}

if (require.main === module) main()

module.exports = { missingGeneratorInputs, indexBundle, parseValuesClass, parseStructureLiterals }
