const assert = require("node:assert/strict")
const Database = require("better-sqlite3")
const Fastify = require("fastify")
const { pack } = require("msgpackr")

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
    CREATE TABLE players_active_mission_counters (
        player_id INTEGER PRIMARY KEY,
        total_used_mana_count INTEGER NOT NULL DEFAULT 0,
        total_gacha_character_count INTEGER NOT NULL DEFAULT 0,
        total_equipment_equip_count INTEGER NOT NULL DEFAULT 0,
        total_unison_set_count INTEGER NOT NULL DEFAULT 0,
        total_party_character_set_count INTEGER NOT NULL DEFAULT 0,
        total_injected_exp_count INTEGER NOT NULL DEFAULT 0,
        total_gacha_campaign_count INTEGER NOT NULL DEFAULT 0,
        practice_quest_challenge_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE party_state (
        player_id INTEGER NOT NULL,
        group_id INTEGER NOT NULL,
        slot INTEGER NOT NULL,
        equipment_count INTEGER NOT NULL,
        unison_count INTEGER NOT NULL,
        character_count INTEGER NOT NULL,
        PRIMARY KEY (player_id, group_id, slot)
    );
    CREATE TABLE players_mails (
        player_id INTEGER NOT NULL,
        receive_time TEXT NOT NULL
    );
`)

const players = new Map([[7, { id: 7, partySlot: 1 }]])
let failPartyWrite = false
stubModule("../src/lib/mission/active-publication-owner", {
    publishActiveMissionOwnerStateWithinTransaction: () => ({
        activeMissionList: [],
        activeMissions: {},
    }),
})
stubModule("../src/data/db", { getDb: () => db })
stubModule("../src/data/domains/player", {
    getPlayerSync: playerId => players.get(playerId) ?? null,
    updatePlayerSync(player) {
        players.set(player.id, { ...players.get(player.id), ...player })
    },
})
stubModule("../src/data/domains/session", {
    getSession: async viewerId => viewerId === "123" ? { accountId: 9 } : null,
})
stubModule("../src/data/activeAccount", { resolvePlayerIdSync: () => 7 })
stubModule("../src/data/domains/character", {
    playerOwnsCharacterSync: (_playerId, characterId) => characterId !== null,
})
stubModule("../src/data/domains/equipment", {
    getPlayerEquipmentListSync: () => ({
        "500001": { stack: 0 },
        "500002": { stack: 0 },
    }),
})
stubModule("../src/data/domains/item", { getPlayerItemsSync: () => ({}) })
stubModule("../src/data/domains/party", {
    getPlayerPartyLoadoutSync() {
        return {
            equipmentIds: [500001, null, null],
            abilitySoulIds: [300002, null, null],
        }
    },
    updatePlayerPartySync(playerId, slot, party, groupId) {
        db.prepare(`
            INSERT INTO party_state VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(player_id, group_id, slot) DO UPDATE SET
                equipment_count = excluded.equipment_count,
                unison_count = excluded.unison_count,
                character_count = excluded.character_count
        `).run(
            playerId,
            groupId,
            slot,
            party.equipmentIds.filter(id => id !== null).length,
            party.unisonCharacterIds.filter(id => id !== null).length,
            party.characterIds.filter(id => id !== null).length,
        )
        if (failPartyWrite) throw new Error("injected party write failure")
    },
    // 活动任务事实加载器会读编队组列表（442b26a4）；本测试不涉及队伍事实，返回空组
    getPlayerPartyGroupListSync: () => ({}),
})
stubModule("../src/lib/special-event-parties", {
    hasValidPartyCategory: value => (
        value !== null
        && typeof value === "object"
        && Number.isInteger(value.party_category)
        && value.party_category >= 0
        && value.party_category <= 4
    ),
    parseGlobalPartyId: partyId => ({ groupId: Math.floor(partyId / 1000), slot: partyId % 1000 }),
    isGlobalPartyIdAllowedForCategory: () => true,
})
stubModule("../src/utils", {
    generateDataHeaders: values => ({ viewer_id: values.viewer_id, result_code: values.result_code ?? 1 }),
    getServerTime: () => Date.parse("2024-05-23T04:00:00.000Z") / 1000,
})

const {
    getActiveMissionCountersSync,
} = require("../src/data/domains/active_mission_counters")
const partyRoutes = require("../src/routes/api/party.ts").default

function partyInfo({ category = 0, partyId = 1001, equipment = [], unison = [], characters = [], abilitySouls = [null, null, null] } = {}) {
    return {
        party_edited: true,
        party_category: category,
        party_name: "test",
        party_id: partyId,
        unison_character_ids: unison,
        equipment_ids: equipment,
        character_ids: characters,
        ability_soul_ids: abilitySouls,
        options: { allow_other_players_to_heal_me: true },
    }
}

async function main() {
    const fastify = Fastify()
    fastify.addHook("onSend", (_request, reply, payload, done) => {
        if (String(reply.getHeader("content-type") ?? "").includes("application/x-msgpack")) {
            done(null, pack(payload))
            return
        }
        done(null, payload)
    })
    await fastify.register(partyRoutes)
    await fastify.ready()
    try {
        const response = await fastify.inject({
            method: "POST",
            url: "/edit",
            payload: {
                viewer_id: 123,
                main_party_id: 1001,
                party_info_list: [partyInfo({ equipment: [500001, null, null], unison: [200001, null, null], characters: [100001, null, null] })],
            },
        })
        assert.equal(response.statusCode, 200, response.body)
        assert.deepEqual(getActiveMissionCountersSync(7), {
            totalUsedManaCount: 0,
            totalGachaCharacterCount: 0,
            totalEquipmentEquipCount: 1,
            totalUnisonSetCount: 1,
            totalPartyCharacterSetCount: 1,
            totalInjectedExpCount: 0,
            totalGachaCampaignCount: 0,
            practiceQuestChallengeCount: 0,
        })

        const beforeFavoriteEditCounters = getActiveMissionCountersSync(7)
        const favoriteEdit = await fastify.inject({
            method: "POST",
            url: "/edit",
            payload: {
                viewer_id: 123,
                main_party_id: 77,
                party_info_list: [partyInfo({
                    category: 99,
                    partyId: 1,
                    unison: [null, null, null],
                    characters: [100002, null, null],
                })],
            },
        })
        assert.equal(favoriteEdit.statusCode, 200, favoriteEdit.body)
        assert.deepEqual(getActiveMissionCountersSync(7), beforeFavoriteEditCounters)
        assert.equal(players.get(7).partySlot, 1001)

        const beforeEmptyEdit = getActiveMissionCountersSync(7)
        const emptyEdit = await fastify.inject({
            method: "POST",
            url: "/edit",
            payload: {
                viewer_id: 123,
                main_party_id: 1001,
                party_info_list: [partyInfo()],
            },
        })
        assert.equal(emptyEdit.statusCode, 200)
        assert.deepEqual(getActiveMissionCountersSync(7), beforeEmptyEdit)

        const preservedLegacySoul = await fastify.inject({
            method: "POST",
            url: "/edit",
            payload: {
                viewer_id: 123,
                main_party_id: 1001,
                party_info_list: [partyInfo({
                    equipment: [500001, null, null],
                    abilitySouls: [300002, null, null],
                })],
            },
        })
        assert.equal(preservedLegacySoul.statusCode, 200, preservedLegacySoul.body)

        const beforeInvalidLoadoutCounters = getActiveMissionCountersSync(7)
        const beforeInvalidLoadout = db.prepare("SELECT * FROM party_state WHERE player_id = 7").all()
        const invalidLoadout = await fastify.inject({
            method: "POST",
            url: "/edit",
            payload: {
                viewer_id: 123,
                main_party_id: 1001,
                party_info_list: [partyInfo({ equipment: [500001, 500001, null] })],
            },
        })
        assert.equal(invalidLoadout.statusCode, 400)
        assert.deepEqual(db.prepare("SELECT * FROM party_state WHERE player_id = 7").all(), beforeInvalidLoadout)
        assert.deepEqual(getActiveMissionCountersSync(7), beforeInvalidLoadoutCounters)

        const beforeFailure = getActiveMissionCountersSync(7)
        const beforeFailureEquipmentCount = db.prepare(
            "SELECT equipment_count FROM party_state WHERE player_id = 7",
        ).get().equipment_count
        failPartyWrite = true
        const failed = await fastify.inject({
            method: "POST",
            url: "/edit",
            payload: {
                viewer_id: 123,
                main_party_id: 1001,
                party_info_list: [partyInfo({ equipment: [500002, null, null] })],
            },
        })
        failPartyWrite = false
        assert.equal(failed.statusCode, 500)
        assert.deepEqual(getActiveMissionCountersSync(7), beforeFailure)
        assert.equal(
            db.prepare("SELECT equipment_count FROM party_state WHERE player_id = 7").get().equipment_count,
            beforeFailureEquipmentCount,
        )
    } finally {
        await fastify.close()
        db.close()
    }
}

main().then(
    () => console.log("party action counter tests passed"),
    error => {
        console.error(error)
        process.exitCode = 1
    },
)
