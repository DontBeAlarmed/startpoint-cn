const assert = require("node:assert/strict")
const Database = require("better-sqlite3")
const Fastify = require("fastify")
const { pack, unpack } = require("msgpackr")

require("./test-workflow/bootstrap.cjs").bootstrap()

function stubModule(relativePath, exports) {
    const modulePath = require.resolve(relativePath)
    require.cache[modulePath] = {
        id: modulePath,
        filename: modulePath,
        loaded: true,
        exports,
    }
}

const db = new Database(":memory:")
db.exec(`
CREATE TABLE player_state (
    player_id INTEGER PRIMARY KEY,
    free_mana INTEGER NOT NULL,
    exp_pool INTEGER NOT NULL,
    rank_point INTEGER NOT NULL,
    total_mana INTEGER NOT NULL,
    total_powerflips INTEGER NOT NULL
);
CREATE TABLE character_state (
    player_id INTEGER NOT NULL,
    character_id INTEGER NOT NULL,
    exp INTEGER NOT NULL,
    PRIMARY KEY (player_id, character_id)
);
CREATE TABLE mission_state (
    player_id INTEGER PRIMARY KEY,
    clear_count INTEGER NOT NULL
);
CREATE TABLE item_state (
    player_id INTEGER NOT NULL,
    item_id INTEGER NOT NULL,
    count INTEGER NOT NULL,
    PRIMARY KEY (player_id, item_id)
);
CREATE TABLE quest_progress (
    player_id INTEGER NOT NULL,
    category INTEGER NOT NULL,
    quest_id INTEGER NOT NULL,
    high_score INTEGER NOT NULL,
    clear_rank INTEGER NOT NULL,
    PRIMARY KEY (player_id, category, quest_id)
);
CREATE TABLE players_active_quests (
    player_id INTEGER PRIMARY KEY,
    play_id TEXT NOT NULL,
    quest_id INTEGER NOT NULL,
    category INTEGER NOT NULL,
    use_boss_boost_point INTEGER NOT NULL DEFAULT 0,
    use_boost_point INTEGER NOT NULL DEFAULT 0,
    is_auto_start_mode INTEGER NOT NULL DEFAULT 0,
    is_multi INTEGER NOT NULL DEFAULT 0,
    entry_item_id INTEGER,
    entry_item_count INTEGER,
    event_id INTEGER,
    continue_count INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE score_history (
    player_id INTEGER NOT NULL,
    play_id TEXT NOT NULL,
    total_damage REAL NOT NULL,
    score REAL,
    UNIQUE (player_id, play_id)
);
CREATE TABLE practice_history (
    player_id INTEGER NOT NULL,
    play_id TEXT NOT NULL,
    total_damage REAL NOT NULL,
    score REAL,
    UNIQUE (player_id, play_id)
);
INSERT INTO player_state VALUES (17, 1000, 2000, 3000, 0, 0);
INSERT INTO character_state VALUES (17, 101, 100);
INSERT INTO mission_state VALUES (17, 0);
INSERT INTO item_state VALUES (17, 40501, 7);
INSERT INTO players_active_quests (player_id, play_id, quest_id, category)
VALUES (17, 'score-play', 1101, 27);
CREATE TRIGGER fail_score_attack_active_delete
AFTER DELETE ON players_active_quests
BEGIN
    SELECT RAISE(ABORT, 'injected active delete failure');
END;
`)

function playerRow() {
    const row = db.prepare("SELECT * FROM player_state WHERE player_id = 17").get()
    return {
        id: 17,
        freeMana: row.free_mana,
        expPool: row.exp_pool,
        rankPoint: row.rank_point,
        totalManaObtained: row.total_mana,
        totalPowerflips: row.total_powerflips,
        totalDashes: 0,
        boostPoint: 0,
        bossBoostPoint: 0,
        freeVmoney: 0,
        paidMana: 0,
        maxComboAchieved: 0,
        stamina: 100,
        staminaHealTime: new Date(0),
        expPooledTime: new Date(0),
        degreeId: 1,
    }
}

function updatePlayer(data) {
    writeAttempts++
    const fields = {
        freeMana: "free_mana",
        expPool: "exp_pool",
        rankPoint: "rank_point",
        totalManaObtained: "total_mana",
        totalPowerflips: "total_powerflips",
    }
    for (const [key, column] of Object.entries(fields)) {
        if (data[key] !== undefined) {
            db.prepare(`UPDATE player_state SET ${column} = ? WHERE player_id = ?`).run(data[key], data.id)
        }
    }
}

let writeAttempts = 0
let failActiveDeleteAfterWrite = false
// 每次任务战斗事实记录拿到的通关判定（断言编排器判定是否传到位）
const missionFactsAccomplished = []
const rewardCampaignCalls = []
let scoreRewardOptions = null
const rewardCampaignLogic = require("../src/lib/reward-campaign")
const scoreQuest = {
    name: "无限演武",
    enemyLevel: 60,
    eventId: 1,
    scoreAttackQuestId: 999999,
    bRankScore: 100,
    aRankScore: 200,
    sRankScore: 300,
    ssRankScore: 400,
    bRankTime: 0,
    aRankTime: 0,
    sRankTime: 0,
    sPlusRankTime: 0,
    rankPointReward: 10,
    characterExpReward: 15,
    manaReward: 15,
    poolExpReward: 15,
    scoreRewardGroupId: 990099,
    scoreRewardGroup: [{
        position: 1,
        name: "",
        type: 0,
        reward_type: 6,
        id: 4,
        count: 1,
        field5: 1,
    }],
    commonRewardCount: 1,
}
const activeQuests = {
    17: {
        questId: 1101,
        category: 27,
        useBossBoostPoint: false,
        useBoostPoint: false,
        isAutoStartMode: false,
        isMulti: false,
        playId: "score-play",
        continueCount: 0,
    },
}

const runtimeContentTables = {
    "config.json": require("../assets/config.json"),
    "daily_challenge_point_lookup.json": require("../assets/daily_challenge_point_lookup.json"),
    "event_challenge_point_map.json": require("../assets/event_challenge_point_map.json"),
    "item_inventory_policy.json": require("../assets/item_inventory_policy.json"),
    "reward_element_map.json": require("../assets/reward_element_map.json"),
    "mission_active.json": require("../assets/mission_active.json"),
    "mission_active_event.json": require("../assets/mission_active_event.json"),
    "mission_active_reward.json": require("../assets/mission_active_reward.json"),
    "additional_reward_rules.json": {
        groups: {
            9001: [{ index: 1, groupStringId: "test", type: 0, id: 40502, number: 2, weight: 1 }],
        },
        collectItemRules: [{
            eventId: 1,
            startAtMs: 0,
            endAtMs: 4_102_444_800_000,
            prerequisite: null,
            categories: [27],
            keyQueries: [null, null],
            thresholds: [{ enemyLevelMin: 60, groupId: 9001 }],
        }],
        bossPickupRules: [],
    },
}

stubModule("../src/data/db", { getDb: () => db })
stubModule("../src/lib/mission/active-publication-owner", {
    publishActiveMissionOwnerStateWithinTransaction: () => ({
        activeMissionList: [],
        activeMissions: {},
    }),
})

stubModule("../src/data/domains/server-settings", {
    getServerGameplaySettingsSync: () => ({ dropMultiplier: 3 }),
})
stubModule("../src/content/runtime/content-snapshot", {
    getContentSnapshot: () => ({
        repository: {
            table: tableName => runtimeContentTables[tableName],
        },
    }),
})
stubModule("../src/content/runtime/table-access", {
    getStrictRuntimeContentTableSync(tableName) {
        if (tableName in runtimeContentTables) return runtimeContentTables[tableName]
        throw new Error(`unexpected strict runtime table ${tableName}`)
    },
})
stubModule("../src/data/domains/quest_active", {
    getPlayerActiveQuestSync(playerId) {
        const row = db.prepare("SELECT * FROM players_active_quests WHERE player_id = ?").get(playerId)
        return row ? {
            playerId: row.player_id,
            playId: row.play_id,
            questId: row.quest_id,
            category: row.category,
            useBossBoostPoint: row.use_boss_boost_point === 1,
            useBoostPoint: row.use_boost_point === 1,
            isAutoStartMode: row.is_auto_start_mode === 1,
            isMulti: row.is_multi === 1,
            coordinatorOrigin: null,
            entryItemId: row.entry_item_id,
            entryItemCount: row.entry_item_count,
            eventId: row.event_id,
            continueCount: row.continue_count,
        } : null
    },
    deletePlayerActiveQuestSync(playerId) {
        writeAttempts++
        db.prepare("DELETE FROM players_active_quests WHERE player_id = ?").run(playerId)
        if (failActiveDeleteAfterWrite) throw new Error("injected active delete post-write failure")
    },
    updatePlayerActiveQuestContinueCountSync() {},
})
stubModule("../src/data/domains/player", {
    getPlayerSync: () => playerRow(),
    updatePlayerSync: updatePlayer,
    getPlayerDailyChallengePointListSync: () => [],
    updatePlayerDailyChallengePointSync() {},
})
stubModule("../src/data/domains/item", {
    getPlayerItemSync(playerId, itemId) {
        return db.prepare("SELECT count FROM item_state WHERE player_id = ? AND item_id = ?").get(playerId, itemId)?.count ?? null
    },
})
const withInventory = (options, operation) => {
    const playerId = options.playerId
    const initial = new Map()
    const touched = new Map()
    const amount = itemId => db.prepare(
        "SELECT count FROM item_state WHERE player_id = ? AND item_id = ?",
    ).get(playerId, itemId)?.count ?? 0
    const before = itemId => {
        if (!initial.has(itemId)) initial.set(itemId, amount(itemId))
        return initial.get(itemId)
    }
    const set = (itemId, count) => {
        writeAttempts++
        db.prepare(`
            INSERT INTO item_state VALUES (?, ?, ?)
            ON CONFLICT(player_id, item_id) DO UPDATE SET count = excluded.count
        `).run(playerId, itemId, count)
    }
    const result = (itemId, obtainedAmount = 0) => ({
        itemId,
        beforeAmount: before(itemId),
        afterAmount: amount(itemId),
        obtainedAmount,
    })
    const inventory = {
        __playerId: playerId,
        __revision: 0,
        read: itemId => result(itemId),
        readMany: itemIds => itemIds.map(itemId => result(itemId)),
        grant(itemId, count) {
            this.__revision++
            set(itemId, amount(itemId) + count)
            touched.set(itemId, (touched.get(itemId) ?? 0) + count)
            return result(itemId, touched.get(itemId))
        },
        grantWithCapacity(itemId, count, maxCount) {
            this.__revision++
            const beforeAmount = amount(itemId)
            const acceptedAmount = Math.min(count, Math.max(0, maxCount - beforeAmount))
            set(itemId, beforeAmount + acceptedAmount)
            touched.set(itemId, (touched.get(itemId) ?? 0) + acceptedAmount)
            return {
                ...result(itemId, touched.get(itemId)),
                beforeAmount,
                requestedAmount: count,
                acceptedAmount,
                overflowAmount: count - acceptedAmount,
            }
        },
        deduct(itemId, count) {
            this.__revision++
            set(itemId, amount(itemId) - count)
            touched.set(itemId, touched.get(itemId) ?? 0)
            return result(itemId, touched.get(itemId))
        },
        restore(itemId, count) {
            this.__revision++
            set(itemId, amount(itemId) + count)
            touched.set(itemId, touched.get(itemId) ?? 0)
            return result(itemId, touched.get(itemId))
        },
        results: () => [...touched.keys()].map(itemId => result(itemId, touched.get(itemId))),
        flush() { return this.results() },
    }
    return operation(inventory)
}
stubModule("../src/lib/inventory", {
    getInventoryBatchCheckpoint: inventory => ({
        playerId: inventory.__playerId,
        revision: inventory.__revision,
    }),
    withDeferredInventoryBatchContextWithinTransactionSync: withInventory,
    withInventoryBatchContextWithinTransactionSync: withInventory,
})
stubModule("../src/data/domains/mail", { getPlayerMailCountSync: () => 0 })
stubModule("../src/data/domains/quest", {
    getPlayerSingleQuestProgressSync(playerId, category, questId) {
        const row = db.prepare("SELECT * FROM quest_progress WHERE player_id = ? AND category = ? AND quest_id = ?").get(playerId, category, questId)
        return row ? { questId, finished: true, highScore: row.high_score, clearRank: row.clear_rank } : null
    },
    insertPlayerQuestProgressSync(playerId, category, progress) {
        writeAttempts++
        db.prepare("INSERT INTO quest_progress VALUES (?, ?, ?, ?, ?)").run(
            playerId, category, progress.questId, progress.highScore, progress.clearRank,
        )
    },
    updatePlayerQuestProgressSync() {},
    // The single write helper counts archived single clears since the
    // quest-clear-archive fact landed; the stub keeps it a no-op like the
    // other quest-counter writes this fixture isolates away.
    incrementPlayerQuestSingleClearSync() {},
})
stubModule("../src/data/domains/character_clear", { incrementPlayerCharacterClearSync() {} })
stubModule("../src/data/domains/mission_battle_facts", { recordMissionBattleResultSync() {} })
stubModule("../src/lib/mission/degree-battle-stat-facts", { recordDegreeBattleStatisticsSync() {} })
stubModule("../src/lib/mission/battle-facts", {
    buildBattleMissionSettlementScopes: () => [
        1,
        2,
        3,
        { category: 5, missionIds: [] },
        6,
        7,
        8,
        10,
    ],
    recordMissionBattleFacts(ctx) {
        writeAttempts++
        missionFactsAccomplished.push(ctx.questAccomplished)
        db.prepare("UPDATE mission_state SET clear_count = clear_count + 1 WHERE player_id = 17").run()
        return { awakeMissionIds: [] }
    },
})
stubModule("../src/data/domains/equipment", {
    getPlayerEquipmentListSync: () => ({}),
    updatePlayerEquipmentSync() {},
})
stubModule("../src/data/domains/score-attack-history", {
    insertPlayerScoreAttackBattleHistorySync(record) {
        writeAttempts++
        return db.prepare(`
            INSERT OR IGNORE INTO score_history (player_id, play_id, total_damage, score)
            VALUES (?, ?, ?, ?)
        `).run(record.playerId, record.playId, record.total_damage, record.score).changes === 1
    },
})
stubModule("../src/data/domains/practice-battle-history", {
    insertPlayerPracticeBattleHistorySync(record) {
        writeAttempts++
        return db.prepare(`
            INSERT OR IGNORE INTO practice_history (player_id, play_id, total_damage, score)
            VALUES (?, ?, ?, ?)
        `).run(record.playerId, record.playId, record.total_damage, record.score).changes === 1
    },
})
stubModule("../src/data/domains/session", { getSession: () => null })
stubModule("../src/data/domains/rushEvent", {
    deletePlayerRushEventPlayedPartyListSync() {},
    getPlayerRushEventPlayedPartiesSync: () => [],
    getPlayerRushEventSync: () => null,
    insertPlayerRushEventClearedFolderSync() {},
    insertPlayerRushEventPlayedPartySync() {},
    updatePlayerRushEventSync() {},
})
stubModule("../src/data/domains/carnivalEvent", {
    getPlayerCarnivalEventRecordsSync: () => [],
    getPlayerClaimedCarnivalRewardIdsSync: () => new Set(),
    insertPlayerClaimedCarnivalRewardIdsSync() {},
    runCarnivalEventTransactionSync: operation => operation(),
    upsertPlayerCarnivalEventRecordSync() {},
})
stubModule("../src/data/domains/degree", { givePlayerDegreeSync: () => false })
stubModule("../src/data/activeAccount", { resolvePlayerIdSync: () => 17 })
// Quest lookups moved to quest-content; assets only re-exports them.
stubModule("../src/lib/quest-content", {
    ...require("../src/lib/quest-content"),
    getQuestFromCategorySync: () => scoreQuest,
})
// Rush/event reward lookups moved to rush-event-content; stubs target the
// owning module because assets only re-exports them as getter bindings.
stubModule("../src/lib/rush-event-content", {
    ...require("../src/lib/rush-event-content"),
    getRushEventFolderClearRewards: () => [],
    getScoreAttackBorderRewards: () => require("../assets/score_attack_border_reward.json"),
})
stubModule("../src/lib/character", {
    getCharactersEvolutionImgLevels: () => [1],
    givePlayerCharactersExpSync(playerId, characterIds, amount) {
        writeAttempts++
        for (const characterId of characterIds) {
            db.prepare("UPDATE character_state SET exp = exp + ? WHERE player_id = ? AND character_id = ?").run(amount, playerId, characterId)
        }
        return {
            add_exp_list: [],
            character_list: [],
            bond_token_status_list: {},
            exp_pool: playerRow().expPool,
        }
    },
})
stubModule("../src/lib/reward-campaign", {
    calculateCharacterBattleExp: rewardCampaignLogic.calculateCharacterBattleExp,
    calculateFixedQuestMana: rewardCampaignLogic.calculateFixedQuestMana,
    calculateFixedQuestPoolExp: rewardCampaignLogic.calculateFixedQuestPoolExp,
    calculateScoreRewardAmount: rewardCampaignLogic.calculateScoreRewardAmount,
    getRewardCampaignTable: () => ({}),
    getRewardCampaignRates(category, questId, now) {
        rewardCampaignCalls.push({ category, questId, now })
        return { item: 2, exp: 2, mana: 2 }
    },
})
stubModule("../src/routes/api/rushEvent", { rushEventFolderMaxRounds: {} })
stubModule("../src/lib/rush", { getSerializedPlayerRushEventPlayedPartiesSync: () => ({ folderParties: null, endlessParties: null }) })
stubModule("../src/lib/mission", {
    getAwakeBattleMissionIds: () => [],
    reconcileActiveMissionFacts: () => [],
    reconcileAwakeUnlockCharacterList: (_playerId, list) => list,
    settleAwakeMissionCandidatesWithEvaluation: () => null,
    settleMissionCategories: () => ({
        missionInfo: [],
        itemList: {},
        characterList: [],
        equipmentList: [],
        degreeIds: [],
    }),
    settleMissionCategoriesWithEvaluation: () => ({
        settlement: {
            missionInfo: [],
            itemList: {},
            characterList: [],
            equipmentList: [],
            degreeIds: [],
            passCardPoints: {},
        },
        invalidatedFactKeys: [],
    }),
    mergeMissionSettlementResponse() {},
})
stubModule("../src/lib/character-growth/owner-publication", {
    publishCharacterGrowthOwnerStateBestEffort: (_playerId, _explicitCharacterIds, characterLists) => ({
        characterList: characterLists.flat(),
        missionSettlement: null,
        growthFacts: [],
    }),
})
stubModule("../src/lib/carnival-rewards", { getCarnivalRewardDefinitions: () => [], grantCarnivalRewards: () => null })
stubModule("../src/lib/equipment", { givePlayerEquipmentSync: () => ({}) })
stubModule("../src/lib/stamina", {
    computeRealTimeStamina: () => 100,
    getRankDegree: () => 1,
    getMaxStamina: () => 100,
})
stubModule("../src/lib/stamina-cost", { getStaminaCost: () => 0 })
stubModule("../src/lib/quest/finish/session-validator", {
    validateSessionAndPlayer: async () => ({ playerId: 17, playerData: playerRow() }),
    validateSessionIdentity: async () => ({ accountId: 1, playerId: 17 }),
})
stubModule("../src/lib/quest/finish/challenge-point", { handleDailyChallengePoint: () => [] })
stubModule("../src/lib/quest/finish/character-clear-tracker", {
    trackCharacterClears() {
        writeAttempts++
        db.prepare("UPDATE mission_state SET clear_count = clear_count + 1 WHERE player_id = 17").run()
    },
})
stubModule("../src/lib/quest/finish/powerflip-tracker", {
    trackPowerflip(ctx) {
        updatePlayer({ id: ctx.playerId, totalPowerflips: playerRow().totalPowerflips + 1 })
    },
})
stubModule("../src/lib/quest/finish/leader-powerflip-tracker", { trackLeaderPowerflip() {} })
stubModule("../src/lib/quest/finish/party-co-clear-tracker", { trackPartyCoClears() {} })
stubModule("../src/lib/quest/active-quest-service", {
    activeQuests,
    persistActiveQuest() {},
    publishActiveQuest() {},
    runAbortActiveQuestTransaction: () => ({ cancelled: false, activeQuest: null, itemList: {} }),
})

const initialState = {
    player: db.prepare("SELECT * FROM player_state").get(),
    character: db.prepare("SELECT * FROM character_state").get(),
    mission: db.prepare("SELECT * FROM mission_state").get(),
    item: db.prepare("SELECT * FROM item_state").get(),
}

function finishStatistics() {
    return {
        clear_phase: 1,
        max_combo_count: 0,
        party: {
            characters: [{ id: 101 }, null, null],
            unison_characters: [null, null, null],
            equipments: [null, null, null],
            ability_soul_ids: [null, null, null],
        },
        zones: [{
            use_power_flip_count: 1,
            use_dash_count: 0,
            damage_deal_total: 1234.5,
            members: [{ origin_damage: 1234.5 }, null, null],
        }],
    }
}

async function finish(fastify, payloadOverrides = {}) {
    const activeQuest = activeQuests[17]
    return fastify.inject({
        method: "POST",
        url: "/finish",
        payload: {
            viewer_id: 800000017,
            play_id: activeQuest.playId,
            quest_id: activeQuest.questId,
            category: activeQuest.category,
            score: 1_500_000,
            elapsed_time_ms: 90000,
            add_mana: 5,
            is_accomplished: true,
            is_restored: false,
            continue_count: 0,
            api_count: 1,
            statistics: finishStatistics(),
            ...payloadOverrides,
        },
    })
}

function transactionalState() {
    return {
        player: db.prepare("SELECT * FROM player_state").get(),
        character: db.prepare("SELECT * FROM character_state").get(),
        mission: db.prepare("SELECT * FROM mission_state").get(),
        item: db.prepare("SELECT * FROM item_state").get(),
        questProgress: db.prepare("SELECT * FROM quest_progress ORDER BY category, quest_id").all(),
        scoreHistory: db.prepare("SELECT * FROM score_history ORDER BY play_id").all(),
        practiceHistory: db.prepare("SELECT * FROM practice_history ORDER BY play_id").all(),
        activeQuest: db.prepare("SELECT * FROM players_active_quests").get(),
    }
}

async function main() {
    let scoreRecordCalls = 0
    const scoreSelection = require("../src/lib/quest/score-reward-selection")
    const selectScoreRewardGrantPlan = scoreSelection.selectScoreRewardGrantPlan
    stubModule("../src/lib/quest/score-reward-selection", {
        ...scoreSelection,
        selectScoreRewardGrantPlan(...args) {
            scoreRewardOptions = args[4]
            return selectScoreRewardGrantPlan(...args)
        },
    })
    const scoreSettlement = require("../src/lib/quest/score-reward-settlement")
    const recordScoreRewardSettlement = scoreSettlement.recordScoreRewardSettlement
    stubModule("../src/lib/quest/score-reward-settlement", {
        ...scoreSettlement,
        recordScoreRewardSettlement(...args) {
            scoreRecordCalls++
            return recordScoreRewardSettlement(...args)
        },
    })
    const routes = require("../src/routes/api/singleBattleQuest").default
    const fastify = Fastify()
    fastify.addHook("onSend", (_request, reply, payload, done) => {
        if (reply.getHeader("content-type") === "application/x-msgpack") {
            done(null, pack(payload).toString("base64"))
            return
        }
        done(null, payload)
    })
    fastify.register(routes)

    const missingTiers = await finish(fastify)
    assert.equal(missingTiers.statusCode, 500)
    assert.equal(writeAttempts, 0)
    assert.deepEqual(db.prepare("SELECT * FROM player_state").get(), initialState.player)
    assert.deepEqual(db.prepare("SELECT * FROM character_state").get(), initialState.character)
    assert.deepEqual(db.prepare("SELECT * FROM mission_state").get(), initialState.mission)
    assert.deepEqual(db.prepare("SELECT * FROM item_state").get(), initialState.item)
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM quest_progress").get().count, 0)
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM score_history").get().count, 0)
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM players_active_quests").get().count, 1)
    assert.ok(activeQuests[17])

    scoreQuest.scoreAttackQuestId = 101
    writeAttempts = 0
    const failed = await finish(fastify)
    assert.equal(failed.statusCode, 500)
    assert.deepEqual(db.prepare("SELECT * FROM player_state").get(), initialState.player)
    assert.deepEqual(db.prepare("SELECT * FROM character_state").get(), initialState.character)
    assert.deepEqual(db.prepare("SELECT * FROM mission_state").get(), initialState.mission)
    assert.deepEqual(db.prepare("SELECT * FROM item_state").get(), initialState.item)
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM quest_progress").get().count, 0)
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM score_history").get().count, 0)
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM players_active_quests").get().count, 1)
    assert.ok(activeQuests[17])
    assert.ok(writeAttempts > 0, failed.body)
    assert.equal(scoreRecordCalls, 0)

    db.exec("DROP TRIGGER fail_score_attack_active_delete")
    writeAttempts = 0
    rewardCampaignCalls.length = 0
    scoreRewardOptions = null
    const succeeded = await finish(fastify)
    assert.equal(succeeded.statusCode, 200, succeeded.body)
    assert.equal(db.prepare("SELECT free_mana FROM player_state WHERE player_id = 17").get().free_mana, 1035)
    assert.equal(db.prepare("SELECT exp_pool FROM player_state WHERE player_id = 17").get().exp_pool, 2030)
    assert.equal(db.prepare("SELECT rank_point FROM player_state WHERE player_id = 17").get().rank_point, 3010)
    assert.equal(db.prepare("SELECT exp FROM character_state WHERE player_id = 17 AND character_id = 101").get().exp, 130)
    assert.equal(db.prepare("SELECT clear_count FROM mission_state WHERE player_id = 17").get().clear_count, 1)
    assert.equal(db.prepare("SELECT count FROM item_state WHERE player_id = 17 AND item_id = 40501").get().count, 8)
    assert.equal(db.prepare("SELECT count FROM item_state WHERE player_id = 17 AND item_id = 40502").get().count, 12)
    assert.equal(db.prepare("SELECT count FROM item_state WHERE player_id = 17 AND item_id = 16").get().count, 6)
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM quest_progress").get().count, 1)
    assert.deepEqual(db.prepare("SELECT * FROM score_history").all(), [{
        player_id: 17,
        play_id: "score-play",
        total_damage: 1234.5,
        score: 1_500_000,
    }])
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM players_active_quests").get().count, 0)
    assert.equal(activeQuests[17], undefined)
    const decoded = unpack(Buffer.from(succeeded.body, "base64"))
    assert.equal(decoded.data.item_list["40501"], 8)
    assert.equal(decoded.data.item_list["40502"], 12)
    assert.deepEqual(decoded.data.drop_additional_reward_ids, [
        { group_id: 9001, index: 1, number: 12 },
    ])
    assert.deepEqual(decoded.data.rewards, {
        overflow_pool_exp: 0,
        converted_pool_exp: 0,
        reward_pool_exp: 30,
        reward_mana: 30,
        field_mana: 5,
    })
    assert.equal(decoded.data.user_info.free_mana, 1035)
    assert.equal(rewardCampaignCalls.length, 1)
    assert.equal(rewardCampaignCalls[0].category, 27)
    assert.equal(rewardCampaignCalls[0].questId, 1101)
    assert.equal(scoreRewardOptions.rewardDate, rewardCampaignCalls[0].now)
    assert.deepEqual(scoreRewardOptions.rewardCampaignRates, { item: 2, exp: 2, mana: 2 })
    assert.equal(scoreRecordCalls, 1)

    // 无限演武以打满计时结算，客户端此时上报 is_accomplished=false：通关由首档
    // 分数线判定，进度行、档位奖励与任务战斗事实都不得因此被跳过（Issue #33）。
    activeQuests[17] = {
        questId: 1102,
        category: 27,
        useBossBoostPoint: false,
        useBoostPoint: false,
        isAutoStartMode: false,
        isMulti: false,
        playId: "score-timeout-play",
        continueCount: 0,
    }
    db.prepare(`
        INSERT INTO players_active_quests (player_id, play_id, quest_id, category)
        VALUES (?, ?, ?, ?)
    `).run(17, "score-timeout-play", 1102, 27)
    const itemCount = itemId => db.prepare(
        "SELECT count FROM item_state WHERE player_id = 17 AND item_id = ?",
    ).get(itemId)?.count ?? 0
    const beforeTimeOut = {
        progressRows: db.prepare("SELECT COUNT(*) AS count FROM quest_progress").get().count,
        item40501: itemCount(40501),
        item40502: itemCount(40502),
        facts: missionFactsAccomplished.length,
    }
    const timedOut = await finish(fastify, { is_accomplished: false })
    assert.equal(timedOut.statusCode, 200, timedOut.body)
    assert.equal(
        db.prepare("SELECT COUNT(*) AS count FROM quest_progress").get().count,
        beforeTimeOut.progressRows + 1,
    )
    assert.deepEqual(
        db.prepare(
            "SELECT player_id, category, quest_id, high_score, clear_rank FROM quest_progress WHERE quest_id = 1102",
        ).get(),
        { player_id: 17, category: 27, quest_id: 1102, high_score: 1_500_000, clear_rank: 5 },
    )
    assert.equal(itemCount(40501), beforeTimeOut.item40501 + 1)
    assert.equal(itemCount(40502), beforeTimeOut.item40502 + 12)
    assert.deepEqual(db.prepare("SELECT play_id, score FROM score_history WHERE play_id = ?").get("score-timeout-play"), {
        play_id: "score-timeout-play",
        score: 1_500_000,
    })
    assert.equal(missionFactsAccomplished.length, beforeTimeOut.facts + 1)
    assert.equal(missionFactsAccomplished.at(-1), true, "任务战斗事实应按分数线判定为通关")
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM players_active_quests").get().count, 0)
    assert.equal(activeQuests[17], undefined)

    // 对照（负例）：分数低于首档分数线——编排器判定未通关。履历照写，但不得写
    // 进度行、不得发档位奖励，任务战斗事实记为未通关（防止判定恒真）。
    activeQuests[17] = {
        questId: 1102,
        category: 27,
        useBossBoostPoint: false,
        useBoostPoint: false,
        isAutoStartMode: false,
        isMulti: false,
        playId: "score-below-border-play",
        continueCount: 0,
    }
    db.prepare(`
        INSERT INTO players_active_quests (player_id, play_id, quest_id, category)
        VALUES (?, ?, ?, ?)
    `).run(17, "score-below-border-play", 1102, 27)
    const beforeBelowBorder = {
        progress: db.prepare("SELECT * FROM quest_progress ORDER BY category, quest_id").all(),
        item40501: itemCount(40501),
        item40502: itemCount(40502),
        facts: missionFactsAccomplished.length,
    }
    const belowBorder = await finish(fastify, { is_accomplished: false, score: 1 })
    assert.equal(belowBorder.statusCode, 200, belowBorder.body)
    assert.deepEqual(
        db.prepare("SELECT * FROM quest_progress ORDER BY category, quest_id").all(),
        beforeBelowBorder.progress,
        "低于首档分数线不得写进度行",
    )
    assert.equal(itemCount(40501), beforeBelowBorder.item40501, "低于首档分数线不得发档位奖励")
    assert.equal(itemCount(40502), beforeBelowBorder.item40502, "低于首档分数线不得发档位奖励")
    assert.deepEqual(db.prepare(
        "SELECT play_id, score FROM score_history WHERE play_id = ?",
    ).get("score-below-border-play"), {
        play_id: "score-below-border-play",
        score: 1,
    }, "战斗履历照写")
    assert.equal(missionFactsAccomplished.length, beforeBelowBorder.facts + 1)
    assert.equal(missionFactsAccomplished.at(-1), false, "任务战斗事实按分数线判定为未通关")
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM players_active_quests").get().count, 0)
    assert.equal(activeQuests[17], undefined)

    activeQuests[17] = {
        questId: 1101,
        category: 1,
        useBossBoostPoint: false,
        useBoostPoint: false,
        isAutoStartMode: false,
        isMulti: false,
        playId: "normal-play",
        continueCount: 0,
    }
    db.prepare(`
        INSERT INTO players_active_quests (player_id, play_id, quest_id, category)
        VALUES (?, ?, ?, ?)
    `).run(17, "normal-play", 1101, 1)
    const beforeNormalFailure = {
        player: db.prepare("SELECT * FROM player_state").get(),
        character: db.prepare("SELECT * FROM character_state").get(),
        mission: db.prepare("SELECT * FROM mission_state").get(),
        item: db.prepare("SELECT * FROM item_state").get(),
        questProgress: db.prepare("SELECT * FROM quest_progress ORDER BY category, quest_id").all(),
    }

    failActiveDeleteAfterWrite = true
    const failedNormal = await finish(fastify)
    failActiveDeleteAfterWrite = false
    assert.equal(failedNormal.statusCode, 500)
    assert.deepEqual(db.prepare("SELECT * FROM player_state").get(), beforeNormalFailure.player)
    assert.deepEqual(db.prepare("SELECT * FROM character_state").get(), beforeNormalFailure.character)
    assert.deepEqual(db.prepare("SELECT * FROM mission_state").get(), beforeNormalFailure.mission)
    assert.deepEqual(db.prepare("SELECT * FROM item_state").get(), beforeNormalFailure.item)
    assert.deepEqual(
        db.prepare("SELECT * FROM quest_progress ORDER BY category, quest_id").all(),
        beforeNormalFailure.questProgress,
    )
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM players_active_quests").get().count, 1)
    assert.ok(activeQuests[17])
    // 首通结算 + 打满计时结算 + 低于首档分数线的负例（履历照写）各记一次
    assert.equal(scoreRecordCalls, 3)

    activeQuests[17] = {
        questId: 1101,
        category: 15,
        useBossBoostPoint: false,
        useBoostPoint: false,
        isAutoStartMode: false,
        isMulti: false,
        playId: "practice-play",
        continueCount: 0,
    }
    db.prepare(`
        UPDATE players_active_quests SET play_id = ?, category = 15 WHERE player_id = 17
    `).run("practice-play")
    for (const [name, zones] of [
        ["empty zones", []],
        ["missing total damage", [{}]],
        ["member damage overflow", [
            { damage_deal_total: 1, members: [{ origin_damage: 1e308 }] },
            { damage_deal_total: 1, members: [{ origin_damage: 1e308 }] },
        ]],
    ]) {
        writeAttempts = 0
        const before = transactionalState()
        const rejected = await finish(fastify, {
            statistics: { ...finishStatistics(), zones },
        })
        const response = JSON.parse(rejected.body)
        assert.equal(rejected.statusCode, 400, name)
        assert.equal(response.message, "Invalid request body.", name)
        assert.equal(writeAttempts, 0, name)
        assert.deepEqual(transactionalState(), before, name)
        assert.ok(activeQuests[17], name)
    }
    const practiceFinished = await finish(fastify)
    assert.equal(practiceFinished.statusCode, 200, practiceFinished.body)
    assert.deepEqual(db.prepare("SELECT * FROM practice_history").all(), [{
        player_id: 17,
        play_id: "practice-play",
        total_damage: 1234.5,
        score: 1_500_000,
    }])

    await fastify.close()
    db.close()
}

main().then(
    () => console.log("score attack route transaction tests passed"),
    error => {
        console.error(error)
        process.exitCode = 1
    },
)
