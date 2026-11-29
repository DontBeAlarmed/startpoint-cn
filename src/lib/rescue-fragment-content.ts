import { getContentSnapshot, type ReadonlyContentRepository } from "../content/runtime/content-snapshot"
import { QuestCategory } from "./types"

export const RESCUE_SILVER_FRAGMENT_ITEM_ID = 49000
export const RESCUE_GOLD_FRAGMENT_ITEM_ID = 49001
export const RESCUE_PURPLE_FRAGMENT_ITEM_ID = 49002

const TABLE_BY_CATEGORY: Readonly<Partial<Record<QuestCategory, string>>> = Object.freeze({
    [QuestCategory.BOSS_BATTLE]: "boss_battle_quest.json",
    [QuestCategory.ADVENT_EVENT_SINGLE]: "advent_event_quest.json",
    [QuestCategory.ADVENT_EVENT_MULTI]: "advent_event_quest.json",
    [QuestCategory.WORLD_STORY_EVENT_BOSS_BATTLE]: "world_story_event_boss_battle_quest.json",
    [QuestCategory.RAID_EVENT]: "raid_event_quest.json",
    [QuestCategory.HARD_MULTI_EVENT]: "hard_multi_event_quest.json",
})

const FRAGMENT_BY_QUEST_RANK: Readonly<Partial<Record<number, number>>> = Object.freeze({
    1: RESCUE_SILVER_FRAGMENT_ITEM_ID, // 初级
    2: RESCUE_SILVER_FRAGMENT_ITEM_ID, // 中级
    3: RESCUE_GOLD_FRAGMENT_ITEM_ID, // 高级
    4: RESCUE_PURPLE_FRAGMENT_ITEM_ID, // 超级
    5: RESCUE_GOLD_FRAGMENT_ITEM_ID, // 高级+
    6: RESCUE_PURPLE_FRAGMENT_ITEM_ID, // 超级+
    7: RESCUE_PURPLE_FRAGMENT_ITEM_ID, // 地狱级
    8: RESCUE_PURPLE_FRAGMENT_ITEM_ID, // 决战级
})

type RescueQuestTable = Readonly<Record<string, { questRank?: number; rankPointReward?: number }>>

export function getRescueQuestRank(
    category: number,
    questId: number,
    repository: ReadonlyContentRepository = getContentSnapshot().repository,
): number | null {
    const tableName = TABLE_BY_CATEGORY[category as QuestCategory]
    if (tableName === undefined || !Number.isSafeInteger(questId)) return null
    const quest = repository.table<RescueQuestTable>(tableName)[String(Math.abs(questId))]
    // The Advent table also contains non-battle rows.
    if (quest?.rankPointReward === undefined || !Number.isSafeInteger(quest.questRank)) return null
    return quest.questRank ?? null
}

export function getRescueFragmentItemId(category: number, questId: number): number | null {
    const rank = getRescueQuestRank(category, questId)
    return rank === null ? null : FRAGMENT_BY_QUEST_RANK[rank] ?? null
}
