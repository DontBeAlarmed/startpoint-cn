"use strict"

const assert = require("node:assert/strict")
const test = require("node:test")
require("./test-workflow/bootstrap.cjs").bootstrap()

const adventEventQuests = require("../assets/advent_event_quest.json")
const additionalRewardRules = require("../assets/additional_reward_rules.json")
const { QuestCategory, RewardType } = require("../src/lib/types")
const { installFrozenTestContentSnapshot } = require("./helpers/content-snapshot-fixture.cjs")
const restoreContentSnapshot = require("./helpers/install-bundled-gameplay-snapshot.cjs")
    .installBundledGameplaySnapshot()
const {
    getRescueFragmentReward,
    resolveLocalRescueFragmentEligibility,
    RESCUE_PURPLE_FRAGMENT_ITEM_ID,
    RESCUE_GOLD_FRAGMENT_ITEM_ID,
    RESCUE_SILVER_FRAGMENT_ITEM_ID,
    settleRescueFragmentReward,
} = require("../src/multi/rescue-fragment-reward")

process.once("exit", restoreContentSnapshot)

test("rescue reward mapping follows the active runtime quest snapshot", () => {
    const installed = installFrozenTestContentSnapshot({
        tables: {
            "boss_battle_quest.json": {
                777001: { rankPointReward: 999, questRank: 4 },
                777002: { rankPointReward: 999 },
            },
        },
    })
    try {
        assert.deepEqual(
            getRescueFragmentReward(QuestCategory.BOSS_BATTLE, 777001),
            { type: RewardType.ITEM, id: RESCUE_PURPLE_FRAGMENT_ITEM_ID, count: 10 },
        )
        assert.equal(getRescueFragmentReward(QuestCategory.BOSS_BATTLE, 777002), null)
    } finally {
        installed.restore()
    }
})

test("maps supported multiplayer quest tiers to ten rescue fragments", () => {
    assert.deepEqual(
        getRescueFragmentReward(QuestCategory.BOSS_BATTLE, 1001001),
        { type: RewardType.ITEM, id: RESCUE_SILVER_FRAGMENT_ITEM_ID, count: 10 },
    )
    assert.deepEqual(
        getRescueFragmentReward(QuestCategory.BOSS_BATTLE, 1001003),
        { type: RewardType.ITEM, id: RESCUE_PURPLE_FRAGMENT_ITEM_ID, count: 10 },
    )
    assert.deepEqual(
        getRescueFragmentReward(QuestCategory.HARD_MULTI_EVENT, 1001),
        { type: RewardType.ITEM, id: RESCUE_PURPLE_FRAGMENT_ITEM_ID, count: 10 },
    )
    assert.equal(getRescueFragmentReward(QuestCategory.MAIN, 1), null)
    for (const [category, questId, id] of [
        [QuestCategory.BOSS_BATTLE, 1003001, RESCUE_SILVER_FRAGMENT_ITEM_ID],
        [QuestCategory.BOSS_BATTLE, 1003002, RESCUE_GOLD_FRAGMENT_ITEM_ID],
        [QuestCategory.BOSS_BATTLE, 1006004, RESCUE_GOLD_FRAGMENT_ITEM_ID],
        [QuestCategory.BOSS_BATTLE, 1006003, RESCUE_PURPLE_FRAGMENT_ITEM_ID],
        [QuestCategory.BOSS_BATTLE, 1020001, RESCUE_GOLD_FRAGMENT_ITEM_ID],
        [QuestCategory.BOSS_BATTLE, 1020003, RESCUE_PURPLE_FRAGMENT_ITEM_ID],
        [QuestCategory.ADVENT_EVENT_MULTI, 1005, RESCUE_GOLD_FRAGMENT_ITEM_ID],
        [QuestCategory.ADVENT_EVENT_MULTI, 200071002, RESCUE_PURPLE_FRAGMENT_ITEM_ID],
        [QuestCategory.WORLD_STORY_EVENT_BOSS_BATTLE, 100100004, RESCUE_PURPLE_FRAGMENT_ITEM_ID],
        [QuestCategory.RAID_EVENT, 1002, RESCUE_GOLD_FRAGMENT_ITEM_ID],
    ]) {
        assert.deepEqual(getRescueFragmentReward(category, questId), { type: RewardType.ITEM, id, count: 10 })
    }
})

test("normalizes single-player advent category to the multiplayer advent table", () => {
    const rewardsByItemId = new Map()
    for (const [rawQuestId, quest] of Object.entries(adventEventQuests)) {
        const questId = Number(rawQuestId)
        if (!Number.isSafeInteger(questId) || quest.rankPointReward === undefined) continue
        const reward = getRescueFragmentReward(QuestCategory.ADVENT_EVENT_MULTI, questId)
        if (reward === null) continue

        const questIds = rewardsByItemId.get(reward.id) ?? []
        questIds.push(questId)
        rewardsByItemId.set(reward.id, questIds)
        assert.deepEqual(getRescueFragmentReward(QuestCategory.ADVENT_EVENT_SINGLE, questId), reward)
    }

    const expectedItemIds = [
        RESCUE_SILVER_FRAGMENT_ITEM_ID,
        RESCUE_GOLD_FRAGMENT_ITEM_ID,
        RESCUE_PURPLE_FRAGMENT_ITEM_ID,
    ]
    for (const itemId of expectedItemIds) {
        const questIds = rewardsByItemId.get(itemId) ?? []
        assert.ok(questIds.length > 0)
        assert.deepEqual(
            getRescueFragmentReward(QuestCategory.ADVENT_EVENT_SINGLE, questIds[0]),
            getRescueFragmentReward(QuestCategory.ADVENT_EVENT_MULTI, questIds[0]),
        )
    }
    assert.equal(getRescueFragmentReward(QuestCategory.ADVENT_EVENT_SINGLE, 999999999), null)
    assert.deepEqual(
        getRescueFragmentReward(QuestCategory.MAIN, 1),
        null,
    )
    assert.deepEqual(
        getRescueFragmentReward(QuestCategory.BOSS_BATTLE, 1001001),
        { type: RewardType.ITEM, id: RESCUE_SILVER_FRAGMENT_ITEM_ID, count: 10 },
    )
    assert.deepEqual(
        getRescueFragmentReward(QuestCategory.HARD_MULTI_EVENT, 1001),
        { type: RewardType.ITEM, id: RESCUE_PURPLE_FRAGMENT_ITEM_ID, count: 10 },
    )
})

test("keeps rescue fragments out of unofficial additional reward groups", () => {
    const officialGroupIds = new Set(Object.keys(additionalRewardRules.groups).map(Number))
    assert.equal(
        [490000, 490001, 490002].some(groupId => officialGroupIds.has(groupId)),
        false,
    )

    assert.deepEqual(settleRescueFragmentReward({
        eligible: true,
        questAccomplished: true,
        questCategory: QuestCategory.BOSS_BATTLE,
        questId: 1001001,
    }, rewards => ({ items: { [rewards[0].id]: rewards[0].count } })), {
        items: { [RESCUE_SILVER_FRAGMENT_ITEM_ID]: 10 },
    })
})

test("settles only successful enabled multiplayer compatibility rewards", () => {
    const granted = []
    const grant = rewards => {
        granted.push(rewards)
        return { items: { [rewards[0].id]: 25 } }
    }
    const enabled = settleRescueFragmentReward({
        eligible: true,
        questAccomplished: true,
        questCategory: QuestCategory.BOSS_BATTLE,
        questId: 1001001,
    }, grant)
    assert.equal(granted.length, 1)
    assert.equal(enabled.items[RESCUE_SILVER_FRAGMENT_ITEM_ID], 25)

    for (const input of [
        { eligible: false, questAccomplished: true },
        { eligible: true, questAccomplished: false },
    ]) {
        assert.deepEqual(settleRescueFragmentReward({
            ...input,
            questCategory: QuestCategory.BOSS_BATTLE,
            questId: 1001001,
        }, grant), null)
    }
    assert.equal(granted.length, 1)
})

test("settles normalized advent rewards with the same success gate", () => {
    const granted = []
    const grant = rewards => {
        granted.push(rewards)
        return { items: { [rewards[0].id]: 10 } }
    }
    const enabled = settleRescueFragmentReward({
        eligible: true,
        questAccomplished: true,
        questCategory: QuestCategory.ADVENT_EVENT_SINGLE,
        questId: 1002,
    }, grant)
    assert.equal(granted.length, 1)
    assert.equal(enabled.items[RESCUE_SILVER_FRAGMENT_ITEM_ID], 10)

    for (const input of [
        { eligible: false, questAccomplished: true },
        { eligible: true, questAccomplished: false },
    ]) {
        assert.deepEqual(settleRescueFragmentReward({
            ...input,
            questCategory: QuestCategory.ADVENT_EVENT_SINGLE,
            questId: 1002,
    }, grant), null)
    }
    assert.equal(granted.length, 1)
})

test("freezes the local rescue eligibility from bell response and switches", () => {
    // 客机:OFF=严格官服(仅铃铛响应者,Battle_Boss L57);ON=特化放宽(所有客机)
    for (const bellResponded of [false, true]) {
        assert.equal(resolveLocalRescueFragmentEligibility({
            allMultiRoomsEligible: false,
            isRoomHost: false,
            hostSelfRescueEnabled: true,
            bellResponded,
        }), bellResponded, `OFF 严格模式 bellResponded=${bellResponded}`)
        assert.equal(resolveLocalRescueFragmentEligibility({
            allMultiRoomsEligible: true,
            isRoomHost: false,
            hostSelfRescueEnabled: true,
            bellResponded,
        }), true, `ON 特化放宽 bellResponded=${bellResponded}`)
    }

    // 房主:OFF=救援发起方不适用(即便响应了——结构上不可能,防御性);
    // ON=hostSelfRescueEnabled 单独控制(单人部署的自救路径)
    const hostCases = [
        { hostSelfRescueEnabled: false, bellResponded: false, expected: false },
        { hostSelfRescueEnabled: false, bellResponded: true, expected: false },
        { hostSelfRescueEnabled: true, bellResponded: false, expected: false },
        { hostSelfRescueEnabled: true, bellResponded: true, expected: true },
    ]
    for (const input of hostCases) {
        for (const allMultiRoomsEligible of [false, true]) {
            assert.equal(resolveLocalRescueFragmentEligibility({
                allMultiRoomsEligible,
                isRoomHost: true,
                hostSelfRescueEnabled: input.hostSelfRescueEnabled,
                bellResponded: input.bellResponded,
            }), allMultiRoomsEligible && input.hostSelfRescueEnabled, JSON.stringify(input))
        }
    }
})
