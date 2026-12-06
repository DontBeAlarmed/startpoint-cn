"use strict"

const assert = require("node:assert/strict")
const { randomUUID } = require("node:crypto")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const test = require("node:test")
const Fastify = require("fastify")
const { pack, unpack } = require("msgpackr")

require("./test-workflow/bootstrap.cjs").bootstrap()

let settlement = {}
let facts = {}
try {
    settlement = require("../src/multi/settlement/verifier")
    facts = require("../src/multi/settlement/facts")
} catch {
    // RED: persistent Hub battle facts and settlement verification are introduced here.
}

const { MultiSettlementVerifier } = settlement
const { BattleFactStore } = facts
const { AdmissionRegistry } = require("../src/multi/admission/registry")
const { MULTI_PROTOCOL_VERSION } = require("../src/multi/coordinator/contracts")
const { EmbeddedMultiCoordinator } = require("../src/multi/coordinator/embedded")
const {
    AuthenticationRejectionBuffer,
} = require("../src/multi/hub/authentication-rejections")
const { RemoteMultiCoordinator } = require("../src/multi/coordinator/remote")
const { MultiHubCredentialStore } = require("../src/multi/hub/credential-store")
const { CredentialReloader } = require("../src/multi/hub/credential-reloader")
const { HubClient } = require("../src/multi/hub/client")
const { IdempotencyCache } = require("../src/multi/hub/idempotency")
const { NodeSessionRegistry } = require("../src/multi/hub/node-sessions")
const { buildMultiHubControlApp } = require("../src/multi/hub/server")
const { disbandRoom, getRoom, updateRoomState } = require("../src/multi/room/manager")
const { sessionManager } = require("../src/multi/state/SessionManager")

const host = Object.freeze({ nodeSessionId: "node-host", viewerId: 101 })
const guest = Object.freeze({ nodeSessionId: "node-guest", viewerId: 202 })

function status(overrides = {}) {
    return Object.freeze({
        battleSessionId: "battle-1",
        roomNumber: "123456",
        host,
        participants: [host, guest],
        finalized: true,
        ...overrides,
    })
}

test("settlement verifier queries all persistent identity fields and derives host role", async () => {
    assert.equal(typeof MultiSettlementVerifier, "function")
    const calls = []
    const verifier = new MultiSettlementVerifier({
        getBattleStatus: async input => {
            calls.push(input)
            return { ok: true, value: status() }
        },
    })

    assert.deepEqual(await verifier.verify({
        nodeSessionId: guest.nodeSessionId,
        viewerId: guest.viewerId,
        roomNumber: "123456",
        battleSessionId: "battle-1",
    }), { ok: true, isHost: false })
    assert.deepEqual(calls, [{
        participant: guest,
        roomNumber: "123456",
        battleSessionId: "battle-1",
    }])
})

test("settlement verifier accepts a Hub-authorized rotated node session", async () => {
    const rotatedHost = { nodeSessionId: "node-host-rotated", viewerId: host.viewerId }
    const verifier = new MultiSettlementVerifier({
        getBattleStatus: async () => ({
            ok: true,
            value: status({ host: rotatedHost, participants: [rotatedHost, guest] }),
        }),
    })

    assert.deepEqual(await verifier.verify({
        nodeSessionId: rotatedHost.nodeSessionId,
        viewerId: rotatedHost.viewerId,
        roomNumber: "123456",
        battleSessionId: "battle-1",
    }), { ok: true, isHost: true })
})

test("settlement verifier does not confuse same viewer ids from different nodes", async () => {
    const guestA = { nodeSessionId: "node-guest-a", viewerId: guest.viewerId }
    const guestB = { nodeSessionId: "node-guest-b", viewerId: guest.viewerId }
    const verifier = new MultiSettlementVerifier({
        getBattleStatus: async () => ({
            ok: true,
            value: status({ participants: [host, guestA, guestB] }),
        }),
    })

    assert.deepEqual(await verifier.verify({
        nodeSessionId: guestA.nodeSessionId,
        viewerId: guestA.viewerId,
        roomNumber: "123456",
        battleSessionId: "battle-1",
    }), { ok: true, isHost: false })
    assert.deepEqual(await verifier.verify({
        nodeSessionId: "node-guest-forged",
        viewerId: guest.viewerId,
        roomNumber: "123456",
        battleSessionId: "battle-1",
    }), { ok: false })
})

test("settlement verifier fails closed for unavailable or forged Hub facts", async () => {
    assert.equal(typeof MultiSettlementVerifier, "function")
    for (const coordinatorResult of [
        { ok: false, error: "HUB_UNAVAILABLE" },
        { ok: true, value: status({ finalized: false }) },
        { ok: true, value: status({ participants: [host] }) },
        { ok: true, value: status({ roomNumber: "wrong-room" }) },
        { ok: true, value: status({ battleSessionId: "wrong-battle" }) },
    ]) {
        const verifier = new MultiSettlementVerifier({
            getBattleStatus: async () => coordinatorResult,
        })
        assert.deepEqual(await verifier.verify({
            nodeSessionId: guest.nodeSessionId,
            viewerId: guest.viewerId,
            roomNumber: "123456",
            battleSessionId: "battle-1",
        }), { ok: false })
    }
})

test("Hub battle facts survive room release but expire within thirty minutes", () => {
    assert.equal(typeof BattleFactStore, "function")
    let now = 1_000
    let sequence = 0
    const store = new BattleFactStore({
        now: () => now,
        createBattleSessionId: () => `battle-${++sequence}`,
    })
    const started = store.startBattle({
        roomNumber: "123456",
        host,
        participants: [host, guest],
    })
    assert.equal(started.battleSessionId, "battle-1")
    assert.equal(store.startBattle({
        roomNumber: "123456",
        host,
        participants: [host, guest],
    }).battleSessionId, "battle-1", "repeated starts share one persistent identity")

    assert.equal(store.markFinalized({
        participant: guest,
        roomNumber: "123456",
        battleSessionId: "battle-1",
    }).ok, true)
    assert.throws(() => store.startBattle({
        roomNumber: "123456",
        host,
        participants: [host, guest],
    }), /finalized/i)
    store.releaseRoom("123456")
    assert.deepEqual(store.getBattleStatus({
        participant: guest,
        roomNumber: "123456",
        battleSessionId: "battle-1",
    }), { ok: true, value: status({ battleSessionId: "battle-1" }) })

    now += 30 * 60 * 1000
    assert.deepEqual(store.getBattleStatus({
        participant: guest,
        roomNumber: "123456",
        battleSessionId: "battle-1",
    }), { ok: false, error: "ROOM_NOT_FOUND" })
})

test("Hub battle fact retention keeps the first finalize deadline after participant removal", () => {
    let now = 1_000
    const store = new BattleFactStore({
        now: () => now,
        retentionMs: 100,
        createBattleSessionId: () => "fixed-deadline-battle",
    })
    const started = store.startBattle({
        roomNumber: "123456",
        host,
        participants: [host, guest],
    })
    assert.equal(store.markFinalized({
        participant: host,
        roomNumber: "123456",
        battleSessionId: started.battleSessionId,
    }).ok, true)

    now += 50
    assert.equal(store.removeParticipant({
        participant: host,
        roomNumber: "123456",
    }).ok, true)
    assert.equal(store.markFinalized({
        participant: guest,
        roomNumber: "123456",
        battleSessionId: started.battleSessionId,
    }).ok, true)
    store.releaseRoom("123456")

    now = 1_099
    assert.equal(store.getBattleStatus({
        participant: guest,
        roomNumber: "123456",
        battleSessionId: started.battleSessionId,
    }).ok, true)
    now = 1_100
    assert.deepEqual(store.getBattleStatus({
        participant: guest,
        roomNumber: "123456",
        battleSessionId: started.battleSessionId,
    }), { ok: false, error: "ROOM_NOT_FOUND" })
})

test("Hub battle facts discard unfinished records when their room is released", () => {
    const store = new BattleFactStore({ createBattleSessionId: () => "abandoned-battle" })
    store.startBattle({ roomNumber: "123456", host, participants: [host, guest] })
    store.releaseRoom("123456")

    assert.deepEqual(store.getBattleStatus({
        participant: host,
        roomNumber: "123456",
        battleSessionId: "abandoned-battle",
    }), { ok: false, error: "ROOM_NOT_FOUND" })
})

test("an emptied battle is abandoned, not fully finalized", () => {
    const store = new BattleFactStore({ createBattleSessionId: () => "emptied-battle" })
    store.startBattle({ roomNumber: "123456", host, participants: [host, guest] })
    // Every participant left through abort/node-session cleanup before any
    // finalize: the record is empty and must not read as "everyone finished".
    assert.equal(store.removeParticipant({ participant: host, roomNumber: "123456" }).ok, true)
    assert.equal(store.removeParticipant({ participant: guest, roomNumber: "123456" }).ok, true)
    assert.equal(store.hasAnyFinalized({ roomNumber: "123456", battleSessionId: "emptied-battle" }), false)

    assert.equal(
        store.isFullyFinalized({ roomNumber: "123456", battleSessionId: "emptied-battle" }),
        false,
        "an empty participant set is an abandoned battle, not a completed one",
    )
})

test("removing the last guest still releases when the remaining host finalized", () => {
    const store = new BattleFactStore({ createBattleSessionId: () => "last-guest-battle" })
    store.startBattle({ roomNumber: "123456", host, participants: [host, guest] })
    store.markFinalized({ participant: host, roomNumber: "123456", battleSessionId: "last-guest-battle" })

    assert.equal(store.removeParticipant({
        participant: guest,
        roomNumber: "123456",
    }).ok, true, "an unfinalized last guest can still leave")

    assert.equal(store.isFullyFinalized({
        roomNumber: "123456",
        battleSessionId: "last-guest-battle",
    }), true, "all remaining real participants finalized still releases")
})

test("removing the last finalized guest still releases with a finalized host", () => {
    const store = new BattleFactStore({ createBattleSessionId: () => "last-done-guest-battle" })
    store.startBattle({ roomNumber: "123456", host, participants: [host, guest] })
    store.markFinalized({ participant: host, roomNumber: "123456", battleSessionId: "last-done-guest-battle" })
    store.markFinalized({ participant: guest, roomNumber: "123456", battleSessionId: "last-done-guest-battle" })

    assert.equal(store.removeParticipant({
        participant: guest,
        roomNumber: "123456",
    }).ok, true, "a finalized last guest can still be removed")

    assert.equal(store.isFullyFinalized({
        roomNumber: "123456",
        battleSessionId: "last-done-guest-battle",
    }), true)
})

test("Hub battle facts reject forged participants and bound retained records", () => {
    assert.equal(typeof BattleFactStore, "function")
    let sequence = 0
    const store = new BattleFactStore({
        maxRecords: 2,
        createBattleSessionId: () => `battle-${++sequence}`,
    })
    for (const roomNumber of ["100001", "100002", "100003"]) {
        const battle = store.startBattle({ roomNumber, host, participants: [host, guest] })
        store.markFinalized({
            participant: host,
            roomNumber,
            battleSessionId: battle.battleSessionId,
        })
        store.releaseRoom(roomNumber)
    }
    assert.deepEqual(store.getBattleStatus({
        participant: host,
        roomNumber: "100001",
        battleSessionId: "battle-1",
    }), { ok: false, error: "ROOM_NOT_FOUND" })
    assert.deepEqual(store.getBattleStatus({
        participant: { nodeSessionId: "forged-node", viewerId: guest.viewerId },
        roomNumber: "100003",
        battleSessionId: "battle-3",
    }), { ok: false, error: "ROOM_PERMISSION_DENIED" })
})

test("Hub battle facts preserve live records when capacity is exhausted", () => {
    let now = 1_000
    let sequence = 0
    const store = new BattleFactStore({
        now: () => now,
        retentionMs: 10,
        maxRecords: 2,
        createBattleSessionId: () => `battle-${++sequence}`,
    })
    const active = store.startBattle({
        roomNumber: "100001",
        host,
        participants: [host, guest],
    })
    const finalized = store.startBattle({
        roomNumber: "100002",
        host,
        participants: [host, guest],
    })
    assert.equal(store.markFinalized({
        participant: host,
        roomNumber: "100002",
        battleSessionId: finalized.battleSessionId,
    }).ok, true)
    now += 10

    assert.equal(store.startBattle({
        roomNumber: "100001",
        host,
        participants: [host, guest],
    }).battleSessionId, active.battleSessionId, "repeated starts do not consume capacity")
    assert.throws(() => store.startBattle({
        roomNumber: "100003",
        host,
        participants: [host, guest],
    }), /capacity/i)
    assert.equal(sequence, 2, "capacity failure does not consume a battle session id")
    assert.equal(store.getActiveBattleSessionId("100001"), active.battleSessionId)
    assert.equal(store.getActiveBattleSessionId("100002"), finalized.battleSessionId)
    assert.equal(store.getBattleStatus({
        participant: host,
        roomNumber: "100001",
        battleSessionId: active.battleSessionId,
    }).ok, true)
    assert.equal(store.getBattleStatus({
        participant: host,
        roomNumber: "100002",
        battleSessionId: finalized.battleSessionId,
    }).ok, true)

    store.releaseRoom("100002")
    const replacement = store.startBattle({
        roomNumber: "100003",
        host,
        participants: [host, guest],
    })
    assert.equal(replacement.battleSessionId, "battle-3")
    assert.equal(store.getActiveBattleSessionId("100001"), active.battleSessionId)
    assert.deepEqual(store.getBattleStatus({
        participant: host,
        roomNumber: "100002",
        battleSessionId: finalized.battleSessionId,
    }), { ok: false, error: "ROOM_NOT_FOUND" })
})

test("rotated guest session takes ownership before the old session is swept", () => {
    const oldGuest = { nodeSessionId: "guest-session-old", viewerId: guest.viewerId }
    const rotatedGuest = { nodeSessionId: "guest-session-new", viewerId: guest.viewerId }
    const store = new BattleFactStore({ createBattleSessionId: () => "rotation-battle" })
    const started = store.startBattle({
        roomNumber: "rotation-room",
        host,
        participants: [host, oldGuest],
    })
    const oldInput = {
        participant: oldGuest,
        credentialId: "guest-credential",
        roomNumber: "rotation-room",
        battleSessionId: started.battleSessionId,
    }
    assert.equal(store.authorizeParticipant(oldInput).ok, true)
    assert.equal(store.markFinalized(oldInput).ok, true)

    const rotatedInput = { ...oldInput, participant: rotatedGuest }
    assert.equal(store.getBattleStatus(rotatedInput).ok, true)
    assert.equal(
        store.removeParticipantsByNodeSession("rotation-room", oldGuest.nodeSessionId),
        null,
        "the expired session no longer owns the finalized guest",
    )
    const retained = store.getBattleStatus(rotatedInput)
    assert.equal(retained.ok, true)
    assert.deepEqual(retained.value.participants, [host, rotatedGuest])
    assert.equal(retained.value.finalized, true)
})

test("Hub battle facts isolate same viewer ids by node session", () => {
    const guestA = Object.freeze({ nodeSessionId: "node-guest-a", viewerId: guest.viewerId })
    const guestB = Object.freeze({ nodeSessionId: "node-guest-b", viewerId: guest.viewerId })
    const store = new BattleFactStore({ createBattleSessionId: () => "same-viewer-battle" })
    const started = store.startBattle({
        roomNumber: "same-viewer-room",
        host,
        participants: [host, guestA, guestB],
    })

    const authorize = participant => store.authorizeParticipant({
        participant,
        credentialId: `credential-${participant.nodeSessionId}`,
        roomNumber: "same-viewer-room",
        battleSessionId: started.battleSessionId,
    })
    assert.equal(authorize(guestA).ok, true)
    assert.equal(authorize(guestB).ok, true)
    assert.deepEqual(store.getBattleStatus({
        participant: { nodeSessionId: guestB.nodeSessionId, viewerId: host.viewerId },
        credentialId: "credential-node-guest-b",
        roomNumber: "same-viewer-room",
        battleSessionId: started.battleSessionId,
    }), { ok: false, error: "ROOM_PERMISSION_DENIED" })
    assert.deepEqual(store.getBattleStatus({
        participant: guestA,
        credentialId: "credential-node-guest-b",
        roomNumber: "same-viewer-room",
        battleSessionId: started.battleSessionId,
    }), { ok: false, error: "ROOM_PERMISSION_DENIED" })

    assert.equal(store.markFinalized({
        participant: guestA,
        roomNumber: "same-viewer-room",
        battleSessionId: started.battleSessionId,
    }).ok, true)
    assert.equal(store.getBattleStatus({
        participant: guestA,
        roomNumber: "same-viewer-room",
        battleSessionId: started.battleSessionId,
    }).value.finalized, true)
    assert.equal(store.getBattleStatus({
        participant: guestB,
        roomNumber: "same-viewer-room",
        battleSessionId: started.battleSessionId,
    }).value.finalized, false)

    const removed = store.removeParticipant({
        participant: guestB,
        roomNumber: "same-viewer-room",
    })
    assert.equal(removed.ok, true)
    assert.deepEqual(removed.value.participants, [host, guestA])
})

test("Hub coordinator exposes retained TCP completion facts without finalizing them", async t => {
    const { EmbeddedMultiCoordinator } = require("../src/multi/coordinator/embedded")
    const { addRoomMember, disbandRoom } = require("../src/multi/room/manager")
    const { sessionManager } = require("../src/multi/state/SessionManager")
    const compatibility = Object.freeze({
        multiProtocolVersion: 1,
        APP_VER: "1.8.1",
        RES_VER: "1",
        cdnTargetVersion: "cn",
        contentDigest: `sha256:${"a".repeat(64)}`,
        modeDigest: `sha256:${"b".repeat(64)}`,
    })
    const coordinator = new EmbeddedMultiCoordinator({ allowRemoteParticipants: true })
    const created = await coordinator.createRoom({
        requestId: "remote-settlement-room",
        participant: host,
        partyId: 1,
        category: 1,
        questId: 501,
        leaderCharacterId: 101,
        compatibility,
    })
    assert.equal(created.ok, true)
    const roomNumber = created.value.roomNumber
    addRoomMember(roomNumber, guest)
    const guestClient = sessionManager.createClient({
        writable: false,
        end() {},
    }, guest.viewerId, roomNumber, "guest-lobby-cid")
    guestClient.participant = guest
    assert.equal(sessionManager.addClientToRoom(guestClient).ok, true)
    t.after(() => {
        sessionManager.removeClient(guestClient)
        disbandRoom(roomNumber)
    })
    sessionManager.setBattleParticipants(roomNumber, [
        { connectionId: "host-cid", participant: host },
        { connectionId: "guest-cid", participant: guest },
    ], host)

    const started = await coordinator.startBattle({ participant: guest, roomNumber, compatibility })
    assert.equal(started.ok, true)
    assert.equal(started.value.finalized, false)
    assert.deepEqual(await coordinator.finalizeBattle({
        participant: guest,
        roomNumber,
        battleSessionId: started.value.battleSessionId,
    }), started, "HTTP finalize operation must not manufacture a TCP completion fact")

    sessionManager.markParticipantFinalizedBattle(roomNumber, guest)
    sessionManager.clearBattleSceneState(roomNumber)
    const delayed = await coordinator.getBattleStatus({
        participant: guest,
        roomNumber,
        battleSessionId: started.value.battleSessionId,
    })
    assert.equal(delayed.ok, true)
    assert.equal(delayed.value.finalized, true)
    assert.deepEqual(await coordinator.getBattleStatus({
        participant: { nodeSessionId: "forged-node", viewerId: guest.viewerId },
        roomNumber,
        battleSessionId: started.value.battleSessionId,
    }), { ok: false, error: "ROOM_PERMISSION_DENIED" })
})

const databaseRoot = fs.mkdtempSync(path.join(os.tmpdir(), "multi-remote-settlement-db-"))
const previousDataDirectory = process.env.DATA_DIR
const previousDatabaseDirectory = process.env.WDFP_DATABASE_DIR
process.env.DATA_DIR = databaseRoot
delete process.env.WDFP_DATABASE_DIR

const { installBundledGameplaySnapshot } = require("./helpers/install-bundled-gameplay-snapshot.cjs")
const restoreContentSnapshot = installBundledGameplaySnapshot({
    additionalTableNames: [
        "event_item_shop.json",
        "mission_active.json",
        "mission_active_event.json",
    ],
})
const { closeDatabase, initializeDatabase } = require("../src/data")
const { getDb } = require("../src/data/db")
const { insertAccountSync } = require("../src/data/domains/account")
const { getOrCreateRecruitmentForRoom, recordDeliveries } = require("../src/data/domains/attention")
const {
    getPlayerCollectedItemTotalSync,
    getPlayerItemSync,
} = require("../src/data/domains/item")
const { grantInventoryFixtureItemSync } = require("./helpers/inventory-fixture.cjs")
const { getPlayerPeriodicRewardPointsSync } = require("../src/data/domains/campaign")
const { givePlayerDegreeSync } = require("../src/data/domains/degree")
const { getPlayerSync, insertDefaultPlayerSync, updatePlayerSync } = require("../src/data/domains/player")
const {
    insertPlayerCharacterManaNodesSync,
    updatePlayerCharacterSync,
} = require("../src/data/domains/character")
const { getPlayerCharacterAwakeUnlocksSync } = require("../src/data/domains/character_awake")
const { updatePlayerCategoryMissionSync } = require("../src/data/domains/mission")
const { getPlayerActiveQuestSync } = require("../src/data/domains/quest_active")
const { updateServerGameplaySettingsSync } = require("../src/data/domains/server-settings")
const { activeQuests } = require("../src/lib/quest/active-quest-service")
const { getCharacterFacts } = require("../src/lib/character-content")
const { getCharacterGrowthContent } = require("../src/lib/character-growth-content")
const getCharacterDataSync = characterId => getCharacterFacts().get(characterId)
const getCharacterManaNodesSync = (characterId, level) => getCharacterGrowthContent().getManaBoardNodes(characterId, level)
const { characterExpCaps } = require("../src/lib/character")
const { computeRealTimeStamina, getRankDegree } = require("../src/lib/stamina")
const { registerBattleRoutes } = require("../src/multi/http/battle")
const cnLoadRoutes = require("../src/routes/cn/load").default

process.once("exit", () => {
    closeDatabase()
    restoreContentSnapshot()
    fs.rmSync(databaseRoot, { recursive: true, force: true })
    if (previousDataDirectory === undefined) delete process.env.DATA_DIR
    else process.env.DATA_DIR = previousDataDirectory
    if (previousDatabaseDirectory === undefined) delete process.env.WDFP_DATABASE_DIR
    else process.env.WDFP_DATABASE_DIR = previousDatabaseDirectory
})

const productionQuest = Object.freeze({ category: 13, questId: 2001, ticketId: 500000 })
const activityHardMultiQuest = Object.freeze({ category: 26, questId: 100002001 })
const roomNumber = "123456"
const battleSessionId = "123e4567-e89b-42d3-a456-426614174002"

function startPayload(viewerId, playId, overrides = {}) {
    return {
        viewer_id: viewerId,
        api_count: 1,
        quest_id: productionQuest.questId,
        category: productionQuest.category,
        party_id: 1,
        use_boost_point: false,
        use_boss_boost_point: false,
        is_auto_start_mode: false,
        room_number: roomNumber,
        mate_player_ids: [],
        play_id: playId,
        ...overrides,
    }
}

function finishPayload(viewerId, playId, overrides = {}) {
    return {
        viewer_id: viewerId,
        api_count: 1,
        quest_id: productionQuest.questId,
        category: productionQuest.category,
        room_number: roomNumber,
        play_id: playId,
        score: 0,
        elapsed_time_ms: 1_000,
        add_mana: 0,
        is_accomplished: true,
        continue_count: 0,
        statistics: {
            clear_phase: 1,
            max_combo_count: 0,
            zones: [{ use_power_flip_count: 1 }],
            party: {
                characters: [{ id: 1 }, null, null],
                unison_characters: [null, null, null],
                equipments: [null, null, null],
                ability_soul_ids: [null, null, null],
            },
        },
        mate_player_result: [],
        ...overrides,
    }
}

const compatibility = Object.freeze({
    multiProtocolVersion: MULTI_PROTOCOL_VERSION,
    APP_VER: "1.8.1",
    RES_VER: "20240814",
    cdnTargetVersion: "cn-20240814",
    contentDigest: `sha256:${"a".repeat(64)}`,
    modeDigest: `sha256:${"b".repeat(64)}`,
})

function fetchThroughHub(app) {
    return async (url, init) => {
        const response = await app.inject({
            method: init.method,
            url: new URL(url).pathname,
            headers: init.headers,
            payload: init.body,
        })
        return new Response(response.body, {
            status: response.statusCode,
            headers: response.headers,
        })
    }
}

function createRotatingHub(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "multi-settlement-rotation-hub-"))
    t.after(() => fs.rmSync(root, { recursive: true, force: true }))
    const credentialsPath = path.join(root, "credentials.json")
    const credentialStore = new MultiHubCredentialStore({ credentialsPath })
    const credential = credentialStore.create("rotation-node")
    const reloader = new CredentialReloader({
        credentialsPath,
        intervalMs: 10,
        warn: () => {},
    })
    assert.equal(reloader.reloadIfChanged(), true)
    let now = 10_000
    let generatedIndex = 0
    const generated = [
        "rotation-session-old", "a".repeat(43),
        "rotation-session-new", "b".repeat(43),
    ]
    const coordinator = new EmbeddedMultiCoordinator({ allowRemoteParticipants: true })
    const admissions = new AdmissionRegistry({ now: () => now })
    const sessions = new NodeSessionRegistry({
        now: () => now,
        sessionTtlMs: 1_000,
        generateId: () => generated[generatedIndex++],
        isCredentialEnabled: credentialId => reloader.isCredentialEnabled(credentialId),
        onInvalidated: nodeSessionId => {
            admissions.removeByNodeSession(nodeSessionId)
            coordinator.cleanupNodeSession(nodeSessionId)
        },
    })
    const app = buildMultiHubControlApp({
        coordinator,
        credentialReloader: reloader,
        authenticationRejections: new AuthenticationRejectionBuffer(() => now),
        nodeSessions: sessions,
        admissionIssuer: admissions,
        idempotency: new IdempotencyCache({ now: () => now }),
        getTcpEndpoint: () => ({ host: "hub.internal", port: 8003 }),
    })
    t.after(() => app.close())
    const client = new HubClient({
        hubUrl: new URL("http://hub.example/"),
        token: credential.token,
        fetch: fetchThroughHub(app),
        now: () => now,
    })
    return {
        client,
        coordinator: new RemoteMultiCoordinator(client),
        setNow(value) { now = value },
    }
}

function createSettlementBarrier(expectedCalls = 2) {
    const waiting = []
    let bothWaiting
    const reached = new Promise(resolve => { bothWaiting = resolve })
    return {
        reached,
        verifier: {
            verify: input => new Promise(resolve => {
                waiting.push({ input: structuredClone(input), resolve })
                if (waiting.length === expectedCalls) bothWaiting()
            }),
        },
        release(index, result = { ok: true, isHost: true }) {
            waiting[index].resolve(result)
        },
        calls() {
            return waiting.map(entry => entry.input)
        },
    }
}

async function openProductionHome(label, participant, isHost, settlementVerifier, options = {}) {
    closeDatabase()
    const homeDirectory = path.join(databaseRoot, label)
    process.env.DATA_DIR = homeDirectory
    initializeDatabase()
    const db = getDb()
    const account = insertAccountSync({
        appId: "wf_cn",
        idpAlias: "",
        idpCode: "test",
        idpId: `${label}-${randomUUID()}`,
        status: "normal",
    })
    const playerId = insertDefaultPlayerSync(account.id).id
    updatePlayerSync({
        id: playerId,
        stamina: 100,
        staminaHealTime: new Date(Math.floor(Date.now() / 1_000) * 1_000),
        totalStaminaUsed: 0,
    })
    // R-G04 参加门统一 seed：productionQuest(2001) 与 activityHardMultiQuest
    // (100002001) 的 viewable 前置链。bundled 快照携带门数据，不 seed 则
    // /start 被门拒（断言 200 的用例炸 / origin-gate 用例死等在 gate promise 上）。
    for (const [gateSection, gateQuestId] of [
        [1, 1008004],      // 2001 的门（主线）
        [13, 1038],        // 100002001 的门（挑战副本）
        [7, 200077004],    // 100002001 的门（降临）
    ]) {
        getDb().prepare(`
            INSERT INTO players_quest_progress (
                section, quest_id, finished, unlocked, multi_clear_count, player_id
            ) VALUES (?, ?, 1, 1, 0, ?)
            ON CONFLICT (section, quest_id, player_id) DO UPDATE SET finished = 1
        `).run(gateSection, gateQuestId, playerId)
    }
    const quest = options.quest ?? productionQuest
    if (quest.ticketId !== undefined) grantInventoryFixtureItemSync(playerId, quest.ticketId, 1)
    const entryStamina = computeRealTimeStamina(getPlayerSync(playerId))

    const effectiveRoomNumber = options.roomNumber ?? roomNumber
    const roomHost = isHost ? participant : host
    const roomMembers = [roomHost, participant].filter((member, index, all) => (
        all.findIndex(candidate => candidate.nodeSessionId === member.nodeSessionId
            && candidate.viewerId === member.viewerId) === index
    ))
    const battle = Object.freeze({
        battleSessionId,
        roomNumber: effectiveRoomNumber,
        host: roomHost,
        participants: roomMembers,
        finalized: false,
    })
    const coordinatorCalls = []
    const coordinator = options.coordinator ?? {
        getRoomStatus: async input => {
            coordinatorCalls.push(structuredClone(input))
            return {
                ok: true,
                value: {
                    roomNumber: effectiveRoomNumber,
                    host: roomHost,
                    members: roomMembers,
                    category: quest.category,
                    questId: quest.questId,
                },
            }
        },
        startBattle: async input => {
            coordinatorCalls.push(structuredClone(input))
            if (options.startBattle) return options.startBattle(input, battle)
            return { ok: true, value: battle }
        },
        finalizeBattle: async input => {
            coordinatorCalls.push(structuredClone(input))
            if (options.finalizeBattle) return options.finalizeBattle(input, battle)
            return { ok: true, value: { ...battle, finalized: true } }
        },
        abortBattle: async input => {
            coordinatorCalls.push(structuredClone(input))
            if (options.abortBattle) return options.abortBattle(input)
            return { ok: true, value: undefined }
        },
    }
    const context = {
        resolvePlayerContext: async viewerId => viewerId === participant.viewerId
            ? { playerId, player: getPlayerSync(playerId) }
            : null,
        snapshotProvider: {
            getParticipant: viewerId => options.getParticipant?.(viewerId)
                ?? ({ ...participant, viewerId }),
            getCompatibility: () => ({ ok: true, value: compatibility }),
        },
        questAvailability: { check: () => ({ available: true }) },
        coordinator,
        resolveCoordinatorOrigin: async input => options.resolveCoordinatorOrigin
            ? options.resolveCoordinatorOrigin(input)
            : options.coordinatorOrigin ?? "remote",
        settlementVerifier,
    }
    const app = Fastify({ logger: false })
    app.addHook("onSend", (_request, reply, payload, done) => {
        if (String(reply.getHeader("content-type")).includes("application/x-msgpack")
            && payload !== null
            && typeof payload === "object") {
            done(null, JSON.stringify(payload))
            return
        }
        done(null, payload)
    })
    registerBattleRoutes(app, context)
    await app.ready()
    return { app, db, playerId, accountId: account.id, entryStamina, coordinatorCalls }
}

test("production /finish settles activity hard multi periodic rewards for host and guest", async () => {
    for (const [label, participant, isHost] of [
        ["host", host, true],
        ["guest", guest, false],
    ]) {
        let home
        try {
            home = await openProductionHome(
                `periodic-route-${label}`,
                participant,
                isHost,
                { verify: async () => ({ ok: true, isHost }) },
                { quest: activityHardMultiQuest },
            )
            updateServerGameplaySettingsSync({ dropMultiplier: 1, multiRescueFragmentRewardsEnabled: true })
            const playId = `periodic-route-${label}`
            const questFields = {
                category: activityHardMultiQuest.category,
                quest_id: activityHardMultiQuest.questId,
            }
            const started = await home.app.inject({
                method: "POST",
                url: "/start",
                payload: startPayload(participant.viewerId, playId, questFields),
            })
            assert.equal(started.statusCode, 200, started.body)

            const finished = await home.app.inject({
                method: "POST",
                url: "/finish",
                payload: finishPayload(participant.viewerId, playId, questFields),
            })
            assert.equal(finished.statusCode, 200, finished.body)
            const response = JSON.parse(finished.body).data
            assert.deepEqual(response.drop_periodic_reward_ids, [
                { group_id: 10000002, index: 1, number: 9 },
            ])
            assert.deepEqual(response.user_periodic_reward_point_list, [
                { id: 10000002, point: 1 },
            ])
            assert.equal(response.item_list[40405], 9)
            assert.equal(getPlayerItemSync(home.playerId, 40405), 9)
            assert.equal(response.item_list[49002], 10)
            assert.equal(getPlayerItemSync(home.playerId, 49002), 10)
            assert.deepEqual(
                response.drop_additional_reward_ids.filter(entry => [
                    490000,
                    490001,
                    490002,
                ].includes(entry.group_id)),
                [],
            )
            assert.equal(
                getPlayerPeriodicRewardPointsSync(home.playerId)
                    .find(entry => entry.id === 10000002)?.point,
                1,
            )
        } finally {
            await closeProductionHome(home)
        }
    }
})

test("strict rescue pays the client's difficulty only to a bell guest", async () => {
    const quest = { category: 2, questId: 1006003 } // super, stage index 3
    for (const bellResponded of [false, true]) {
        let home
        try {
            const playId = `strict-rescue-${bellResponded}`
            home = await openProductionHome(playId, guest, false,
                { verify: async () => ({ ok: true, isHost: false }) }, { quest })
            home.db.prepare(`
                INSERT INTO players_quest_progress (
                    section, quest_id, finished, unlocked, multi_clear_count, player_id
                ) VALUES (2, 1006004, 1, 1, 0, ?)
            `).run(home.playerId)
            const questFields = { category: quest.category, quest_id: quest.questId }
            const startFields = { ...questFields }
            if (bellResponded) {
                const recruitment = await getOrCreateRecruitmentForRoom({
                    hostPid: 10,
                    hostViewerId: host.viewerId,
                    category: quest.category,
                    questId: quest.questId,
                    roomNumber,
                    isNewbieHost: true,
                    establisherJson: "{}",
                    nowMs: Date.now(),
                })
                await recordDeliveries(guest.viewerId, [recruitment.id])
                startFields.attention_key = recruitment.attentionKey
            }
            const started = await home.app.inject({
                method: "POST", url: "/start", payload: startPayload(guest.viewerId, playId, startFields),
            })
            assert.equal(started.statusCode, 200, started.body)
            const active = getPlayerActiveQuestSync(home.playerId)
            assert.equal(active?.rescueFragmentEligible, bellResponded)
            assert.equal(active?.newbieRescueEligible, bellResponded)

            const finished = await home.app.inject({
                method: "POST", url: "/finish", payload: finishPayload(guest.viewerId, playId, questFields),
            })
            assert.equal(finished.statusCode, 200, finished.body)
            const response = finished.json().data
            // A new save collects both the 10-fragment drop and its unclaimed super rescue mission.
            assert.equal(response.item_list[49002], bellResponded ? 20 : undefined)
            assert.equal(getPlayerItemSync(home.playerId, 49002), bellResponded ? 20 : null)
            assert.equal(getPlayerItemSync(home.playerId, 49001), null)
            assert.equal(response.mission_info.some(entry => entry.mission_id === 87), bellResponded)
        } finally {
            await closeProductionHome(home)
        }
    }
})

test("production /start reads local rescue eligibility after coordinator origin resolves", async () => {
    let releaseOrigin
    let markOriginReached
    const originReached = new Promise(resolve => { markOriginReached = resolve })
    const originReleased = new Promise(resolve => { releaseOrigin = resolve })
    let home
    try {
        home = await openProductionHome(
            "rescue-origin-order",
            host,
            true,
            { verify: async () => ({ ok: true, isHost: true }) },
            {
                quest: activityHardMultiQuest,
                resolveCoordinatorOrigin: async () => {
                    markOriginReached()
                    await originReleased
                    return "remote"
                },
            },
        )
        updateServerGameplaySettingsSync({
            dropMultiplier: 1,
            multiRescueFragmentRewardsEnabled: true,
            multiRescueHostRewardsEnabled: true,
        })
        const questFields = {
            category: activityHardMultiQuest.category,
            quest_id: activityHardMultiQuest.questId,
        }
        const startPending = home.app.inject({
            method: "POST",
            url: "/start",
            payload: startPayload(host.viewerId, "rescue-origin-order", questFields),
        })
        await originReached
        updateServerGameplaySettingsSync({
            dropMultiplier: 1,
            multiRescueFragmentRewardsEnabled: false,
            multiRescueHostRewardsEnabled: false,
        })
        releaseOrigin()

        const started = await startPending
        assert.equal(started.statusCode, 200, started.body)
        assert.equal(
            getPlayerActiveQuestSync(home.playerId)?.rescueFragmentEligible,
            false,
        )
        assert.equal(getDb().prepare(
            "SELECT rescue_fragment_eligible FROM players_active_quests WHERE player_id = ?",
        ).get(home.playerId).rescue_fragment_eligible, 0)
    } finally {
        releaseOrigin?.()
        await closeProductionHome(home)
    }
})

test("production /finish uses stored SQLite rescue eligibility despite memory and settings drift", async () => {
    for (const [label, participant, isHost, startEligible, finishEligible] of [
        ["host-freeze-on", host, true, true, false],
        ["guest-freeze-off", guest, false, false, true],
    ]) {
        let home
        try {
            home = await openProductionHome(
                label,
                participant,
                isHost,
                { verify: async () => ({ ok: true, isHost }) },
                { quest: activityHardMultiQuest },
            )
            updateServerGameplaySettingsSync({
                dropMultiplier: 1,
                multiRescueFragmentRewardsEnabled: startEligible,
                multiRescueHostRewardsEnabled: startEligible,
            })
            const playId = label
            const questFields = {
                category: activityHardMultiQuest.category,
                quest_id: activityHardMultiQuest.questId,
            }
            const started = await home.app.inject({
                method: "POST",
                url: "/start",
                payload: startPayload(participant.viewerId, playId, questFields),
            })
            assert.equal(started.statusCode, 200, started.body)
            assert.equal(
                getPlayerActiveQuestSync(home.playerId)?.rescueFragmentEligible,
                startEligible,
            )
            assert.equal(getDb().prepare(
                "SELECT rescue_fragment_eligible FROM players_active_quests WHERE player_id = ?",
            ).get(home.playerId).rescue_fragment_eligible, startEligible ? 1 : 0)
            activeQuests[home.playerId].rescueFragmentEligible = !startEligible

            updateServerGameplaySettingsSync({
                dropMultiplier: 1,
                multiRescueFragmentRewardsEnabled: finishEligible,
                multiRescueHostRewardsEnabled: finishEligible,
            })
            const finished = await home.app.inject({
                method: "POST",
                url: "/finish",
                payload: finishPayload(participant.viewerId, playId, questFields),
            })
            assert.equal(finished.statusCode, 200, finished.body)
            const response = JSON.parse(finished.body).data
            assert.equal(response.item_list[49002], startEligible ? 10 : undefined)
            assert.equal(
                getPlayerItemSync(home.playerId, 49002),
                startEligible ? 10 : null,
            )
            assert.deepEqual(
                response.drop_additional_reward_ids.filter(entry => [
                    490000,
                    490001,
                    490002,
                ].includes(entry.group_id)),
                [],
            )
        } finally {
            await closeProductionHome(home)
        }
    }
})

test("production multi /finish publishes the Awake unlock immediately without claiming page rewards", async () => {
    let home
    try {
        home = await openProductionHome(
            "awake-route-multi",
            host,
            true,
            { verify: async () => ({ ok: true, isHost: true }) },
        )
        const rarity = getCharacterDataSync(1).rarity
        updatePlayerCharacterSync(home.playerId, 1, { exp: characterExpCaps[rarity][0] })
        insertPlayerCharacterManaNodesSync(
            home.playerId,
            1,
            Object.keys(getCharacterManaNodesSync(1, 1)).map(Number),
        )
        updatePlayerCategoryMissionSync(home.playerId, 9, 11, 3)
        updatePlayerCategoryMissionSync(home.playerId, 9, 12, 100)
        updatePlayerCategoryMissionSync(home.playerId, 9, 13, 96)
        const itemBefore = Object.fromEntries([1, 2, 3, 4].map(itemId => [
            itemId,
            getPlayerItemSync(home.playerId, itemId) ?? 0,
        ]))
        const playId = "awake-route-multi"
        const started = await home.app.inject({
            method: "POST",
            url: "/start",
            payload: startPayload(host.viewerId, playId),
        })
        assert.equal(started.statusCode, 200, started.body)
        const finished = await home.app.inject({
            method: "POST",
            url: "/finish",
            payload: finishPayload(host.viewerId, playId),
        })
        assert.equal(finished.statusCode, 200, finished.body)
        const response = JSON.parse(finished.body).data
        assert.deepEqual(
            response.mission_info.filter(entry => entry.mission_category_id === 9),
            [],
            "multi finish must not claim category 9 page-owned rewards",
        )
        assert.deepEqual(Object.fromEntries([1, 2, 3, 4].map(itemId => [
            itemId,
            getPlayerItemSync(home.playerId, itemId) ?? 0,
        ])), itemBefore, "multi finish must not grant Awake reward items")
        assert.deepEqual(
            response.character_list.find(entry => entry.character_id === 1)?.mana_board_awake,
            { 1: 1 },
            "multi finish must publish the three-board unlock in the same response",
        )
        assert.deepEqual(getPlayerCharacterAwakeUnlocksSync(home.playerId).get("1"), { 1: 1 })

        const { settleAwakeMissionCandidates } = require("../src/lib/mission/awake-settlement")
        const page = settleAwakeMissionCandidates(
            home.playerId,
            [11, 12, 13, 14],
            new Date("2025-01-01T12:00:00.000Z"),
        )
        assert.deepEqual(page.missionInfo, [
            { mission_category_id: 9, mission_id: 11, mission_reward_id: 111 },
            { mission_category_id: 9, mission_id: 12, mission_reward_id: 121 },
            { mission_category_id: 9, mission_id: 13, mission_reward_id: 131 },
            { mission_category_id: 9, mission_id: 14, mission_reward_id: 141 },
        ], "the category 9 page claim remains the only Awake reward owner")
        assert.deepEqual(Object.fromEntries([1, 2, 3, 4].map(itemId => [
            itemId,
            getPlayerItemSync(home.playerId, itemId) ?? 0,
        ])), {
            1: itemBefore[1] + 10,
            2: itemBefore[2] + 5,
            3: itemBefore[3] + 3,
            4: itemBefore[4] + 1,
        })
    } finally {
        await closeProductionHome(home)
    }
})

async function closeProductionHome(home) {
    if (home) {
        delete activeQuests[home.playerId]
        await home.app.close()
    }
    closeDatabase()
}

function observableSettlementState(db, playerId) {
    const select = (sql, ...parameters) => db.prepare(sql).all(...parameters)
    return {
        player: select("SELECT * FROM players WHERE id = ?", playerId),
        activeQuest: select("SELECT * FROM players_active_quests WHERE player_id = ?", playerId),
        inventory: select("SELECT * FROM players_items WHERE player_id = ? ORDER BY id", playerId),
        rewardHistory: select("SELECT * FROM players_receive_history WHERE player_id = ? ORDER BY id", playerId),
        questHistory: select("SELECT * FROM players_quest_progress WHERE player_id = ? ORDER BY section, quest_id", playerId),
        missionFacts: select("SELECT * FROM players_mission_battle_counters WHERE player_id = ?", playerId),
        missions: select("SELECT * FROM players_category_missions WHERE player_id = ? ORDER BY category, id", playerId),
        mails: select("SELECT * FROM players_mails WHERE player_id = ? ORDER BY id", playerId),
    }
}

function installEntryItemWriteAudit(db, playerId) {
    db.exec(`
        CREATE TABLE w4_multi_entry_item_write_audit (after_amount INTEGER NOT NULL);
        CREATE TRIGGER w4_multi_audit_entry_item_update
        AFTER UPDATE OF amount ON players_items
        WHEN NEW.player_id = ${playerId} AND NEW.id = ${productionQuest.ticketId}
        BEGIN
            INSERT INTO w4_multi_entry_item_write_audit VALUES (NEW.amount);
        END;
        CREATE TRIGGER w4_multi_audit_entry_item_insert
        AFTER INSERT ON players_items
        WHEN NEW.player_id = ${playerId} AND NEW.id = ${productionQuest.ticketId}
        BEGIN
            INSERT INTO w4_multi_entry_item_write_audit VALUES (NEW.amount);
        END;
    `)
}

function entryItemWriteAudit(db) {
    return db.prepare(`
        SELECT after_amount AS afterAmount FROM w4_multi_entry_item_write_audit ORDER BY rowid
    `).all()
}

function resetEntryItemWriteAudit(db) {
    db.prepare("DELETE FROM w4_multi_entry_item_write_audit").run()
}

test("production /start rejects a changed compatibility profile before local entry writes", async () => {
    let home
    try {
        home = await openProductionHome(
            "incompatible-start",
            host,
            true,
            { verify: async () => ({ ok: false }) },
            {
                startBattle(input) {
                    assert.deepEqual(input.compatibility, compatibility)
                    return { ok: false, error: "INCOMPATIBLE_ROOM" }
                },
            },
        )
        const response = await home.app.inject({
            method: "POST",
            url: "/start",
            payload: startPayload(host.viewerId, "incompatible-start"),
        })
        assert.equal(response.statusCode, 400)
        assert.equal(getPlayerSync(home.playerId).stamina, home.entryStamina)
        assert.equal(getPlayerItemSync(home.playerId, productionQuest.ticketId), 1)
        assert.equal(getPlayerActiveQuestSync(home.playerId), null)
    } finally {
        await closeProductionHome(home)
    }
})

test("production /start charges only the host in isolated SQLite home saves", async () => {
    let home
    try {
        home = await openProductionHome("host-home", host, true, { verify: async () => ({ ok: true, isHost: true }) })
        const hostStart = await home.app.inject({
            method: "POST",
            url: "/start",
            payload: startPayload(host.viewerId, "host-start"),
        })
        assert.equal(hostStart.statusCode, 200, hostStart.body)
        assert.deepEqual({
            stamina: getPlayerSync(home.playerId).stamina,
            totalStaminaUsed: getPlayerSync(home.playerId).totalStaminaUsed,
            ticketCount: getPlayerItemSync(home.playerId, productionQuest.ticketId),
            battleSessionId: getPlayerActiveQuestSync(home.playerId).battleSessionId,
            coordinatorOrigin: getPlayerActiveQuestSync(home.playerId).coordinatorOrigin,
        }, {
            stamina: home.entryStamina - 10,
            totalStaminaUsed: 0,
            ticketCount: 0,
            battleSessionId,
            coordinatorOrigin: "remote",
        })
        assert.equal(
            getPlayerCollectedItemTotalSync(home.playerId, productionQuest.ticketId),
            1,
            "host entry deduct must not increase collected total",
        )
        assert.equal(home.coordinatorCalls.every(call => (
            !Object.hasOwn(call, "database") && !Object.hasOwn(call, "grantRewards")
        )), true)
        await closeProductionHome(home)
        home = null

        home = await openProductionHome("guest-home", guest, false, { verify: async () => ({ ok: true, isHost: false }) })
        const guestStart = await home.app.inject({
            method: "POST",
            url: "/start",
            payload: startPayload(guest.viewerId, "guest-start"),
        })
        assert.equal(guestStart.statusCode, 200, guestStart.body)
        assert.deepEqual({
            stamina: getPlayerSync(home.playerId).stamina,
            totalStaminaUsed: getPlayerSync(home.playerId).totalStaminaUsed,
            ticketCount: getPlayerItemSync(home.playerId, productionQuest.ticketId),
            battleSessionId: getPlayerActiveQuestSync(home.playerId).battleSessionId,
            coordinatorOrigin: getPlayerActiveQuestSync(home.playerId).coordinatorOrigin,
        }, {
            stamina: 100,
            totalStaminaUsed: 0,
            ticketCount: 1,
            battleSessionId,
            coordinatorOrigin: "remote",
        })
        assert.equal(
            getPlayerCollectedItemTotalSync(home.playerId, productionQuest.ticketId),
            1,
            "guest no-cost start must not change collected total",
        )
    } finally {
        await closeProductionHome(home)
    }
})

for (const [label, participant, isHost] of [
    ["host", host, true],
    ["guest", guest, false],
]) {
    const expectation = isHost
        ? "restores the host prepaid entry Item"
        : "leaves the guest Item untouched"
    test(`production failed /finish ${expectation}`, async () => {
        let home
        try {
            home = await openProductionHome(
                `failed-finish-${label}`,
                participant,
                isHost,
                { verify: async () => ({ ok: true, isHost }) },
            )
            installEntryItemWriteAudit(home.db, home.playerId)
            const collectedBefore = getPlayerCollectedItemTotalSync(
                home.playerId,
                productionQuest.ticketId,
            )
            const playId = `failed-finish-${label}`
            const started = await home.app.inject({
                method: "POST",
                url: "/start",
                payload: startPayload(participant.viewerId, playId),
            })
            assert.equal(started.statusCode, 200, started.body)
            home.db.prepare(`
                INSERT INTO players_quest_progress (
                    section, quest_id, finished, unlocked, multi_clear_count, player_id
                ) VALUES (?, ?, 0, 1, 0, ?)
                ON CONFLICT (section, quest_id, player_id)
                DO UPDATE SET multi_clear_count = 0
            `).run(productionQuest.category, productionQuest.questId, home.playerId)
            assert.deepEqual(
                entryItemWriteAudit(home.db),
                isHost ? [{ afterAmount: 0 }] : [],
            )
            resetEntryItemWriteAudit(home.db)

            if (isHost) {
                home.db.exec(`
                    CREATE TRIGGER reject_w4_multi_active_quest_delete
                    BEFORE DELETE ON players_active_quests
                    WHEN OLD.player_id = ${home.playerId}
                    BEGIN SELECT RAISE(ABORT, 'forced W4 multi Item restore rollback'); END;
                `)
                const failed = await home.app.inject({
                    method: "POST",
                    url: "/finish",
                    payload: finishPayload(participant.viewerId, playId, {
                        is_accomplished: false,
                    }),
                })
                assert.equal(failed.statusCode, 500, failed.body)
                assert.equal(getPlayerItemSync(home.playerId, productionQuest.ticketId), 0)
                assert.deepEqual(entryItemWriteAudit(home.db), [])
                assert.equal(
                    getPlayerCollectedItemTotalSync(home.playerId, productionQuest.ticketId),
                    collectedBefore,
                )
                assert.notEqual(getPlayerActiveQuestSync(home.playerId), null)
                home.db.exec("DROP TRIGGER reject_w4_multi_active_quest_delete")
            }

            const finished = await home.app.inject({
                method: "POST",
                url: "/finish",
                payload: finishPayload(participant.viewerId, playId, {
                    is_accomplished: false,
                }),
            })
            assert.equal(finished.statusCode, 200, finished.body)
            assert.equal(getPlayerItemSync(home.playerId, productionQuest.ticketId), 1)
            assert.deepEqual(
                entryItemWriteAudit(home.db),
                isHost ? [{ afterAmount: 1 }] : [],
            )
            assert.equal(
                getPlayerCollectedItemTotalSync(home.playerId, productionQuest.ticketId),
                collectedBefore,
            )
            assert.equal(home.db.prepare(`
                SELECT multi_clear_count
                FROM players_quest_progress
                WHERE player_id = ? AND section = ? AND quest_id = ?
            `).get(
                home.playerId,
                productionQuest.category,
                productionQuest.questId,
            ).multi_clear_count, 0, "failed Multi finish must not increment clear count")
            assert.equal(getPlayerActiveQuestSync(home.playerId), null)
        } finally {
            await closeProductionHome(home)
        }
    })
}

test("production failed /finish grants no success-only economy writes", async () => {
    let home
    try {
        home = await openProductionHome(
            "a1-failed-no-rewards",
            host,
            true,
            { verify: async () => ({ ok: true, isHost: true }) },
        )
        const playId = "a1-failed-no-rewards"
        const started = await home.app.inject({
            method: "POST",
            url: "/start",
            payload: startPayload(host.viewerId, playId),
        })
        assert.equal(started.statusCode, 200, started.body)
        const before = getPlayerSync(home.playerId)

        const finished = await home.app.inject({
            method: "POST",
            url: "/finish",
            payload: finishPayload(host.viewerId, playId, {
                is_accomplished: false,
                add_mana: 4_321,
            }),
        })
        assert.equal(finished.statusCode, 200, finished.body)
        const after = getPlayerSync(home.playerId)

        // The host prepaid entry Item is still restored exactly once.
        assert.equal(getPlayerItemSync(home.playerId, productionQuest.ticketId), 1)
        // Hard-multi quest 2001 carries manaReward 2790, poolExpReward 2900 and
        // rankPointReward 1590; a failed settlement grants none of them and the
        // client add_mana contributes nothing.
        assert.equal(after.freeMana, before.freeMana)
        assert.equal(after.expPool, before.expPool)
        assert.equal(after.rankPoint, before.rankPoint)
        assert.equal(after.totalManaObtained ?? 0, before.totalManaObtained ?? 0)
        assert.equal(getPlayerActiveQuestSync(home.playerId), null)
    } finally {
        await closeProductionHome(home)
    }
})

test("production /finish rejects client add_mana above the client int32 field", async () => {
    let home
    try {
        home = await openProductionHome(
            "a1-add-mana-int32-bound",
            host,
            true,
            { verify: async () => ({ ok: true, isHost: true }) },
        )
        const playId = "a1-add-mana-int32-bound"
        const started = await home.app.inject({
            method: "POST",
            url: "/start",
            payload: startPayload(host.viewerId, playId),
        })
        assert.equal(started.statusCode, 200, started.body)
        const before = getPlayerSync(home.playerId)

        const finished = await home.app.inject({
            method: "POST",
            url: "/finish",
            payload: finishPayload(host.viewerId, playId, {
                add_mana: 2_147_483_648,
            }),
        })
        assert.equal(finished.statusCode, 400, finished.body)
        const after = getPlayerSync(home.playerId)
        assert.equal(after.freeMana, before.freeMana)
        assert.equal(after.rankPoint, before.rankPoint)
        assert.notEqual(getPlayerActiveQuestSync(home.playerId), null)
    } finally {
        await closeProductionHome(home)
    }
})

test("production /finish settles through a real HubClient session rotation", async t => {
    const hub = createRotatingHub(t)
    const created = await hub.coordinator.createRoom({
        requestId: "production-finish-rotation",
        participant: { nodeSessionId: "pending", viewerId: host.viewerId },
        partyId: 1,
        category: productionQuest.category,
        questId: productionQuest.questId,
        leaderCharacterId: 101,
        compatibility,
    })
    assert.equal(created.ok, true)
    const remoteRoomNumber = created.value.roomNumber
    const originalParticipant = created.value.host
    t.after(() => {
        sessionManager.clearBattleExpectedCount(remoteRoomNumber)
        disbandRoom(remoteRoomNumber)
    })
    sessionManager.setBattleParticipants(remoteRoomNumber, [{
        connectionId: "production-finish-rotation-host",
        participant: originalParticipant,
    }], originalParticipant)
    assert.equal(updateRoomState(remoteRoomNumber, 4), true)

    let home
    try {
        home = await openProductionHome(
            "production-finish-rotation",
            originalParticipant,
            true,
            new MultiSettlementVerifier(hub.coordinator),
            {
                coordinator: hub.coordinator,
                roomNumber: remoteRoomNumber,
                getParticipant: viewerId => ({
                    nodeSessionId: hub.client.getNodeSessionId() ?? "remote-pending",
                    viewerId,
                }),
            },
        )
        const playId = "production-finish-rotation"
        const started = await home.app.inject({
            method: "POST",
            url: "/start",
            payload: startPayload(host.viewerId, playId, { room_number: remoteRoomNumber }),
        })
        assert.equal(started.statusCode, 200, started.body)
        const storedQuest = getPlayerActiveQuestSync(home.playerId)
        sessionManager.markParticipantFinalizedBattle(remoteRoomNumber, originalParticipant)

        hub.setNow(12_000)
        const finished = await home.app.inject({
            method: "POST",
            url: "/finish",
            payload: finishPayload(host.viewerId, playId, { room_number: remoteRoomNumber }),
        })
        assert.equal(finished.statusCode, 200, finished.body)
        assert.notEqual(hub.client.getNodeSessionId(), originalParticipant.nodeSessionId)
        assert.equal(getPlayerActiveQuestSync(home.playerId), null)
        assert.equal(getRoom(remoteRoomNumber).raising_state, 4)
        assert.equal(sessionManager.getActiveBattleSessionId(remoteRoomNumber), null)
        assert.equal(typeof storedQuest.battleSessionId, "string")
    } finally {
        await closeProductionHome(home)
    }
})

test("production /finish consumes stored stamina cost despite a drifted memory quest", async () => {
    let home
    try {
        home = await openProductionHome(
            "stored-stamina-finish",
            host,
            true,
            { verify: async () => ({ ok: true, isHost: true }) },
        )
        const playId = "stored-stamina-finish"
        const started = await home.app.inject({
            method: "POST",
            url: "/start",
            payload: startPayload(host.viewerId, playId),
        })
        assert.equal(started.statusCode, 200, started.body)
        const storedQuest = getPlayerActiveQuestSync(home.playerId)
        assert.equal(typeof storedQuest.staminaCost, "number")
        activeQuests[home.playerId].staminaCost = storedQuest.staminaCost + 17

        const finished = await home.app.inject({
            method: "POST",
            url: "/finish",
            payload: finishPayload(host.viewerId, playId),
        })
        assert.equal(finished.statusCode, 200, finished.body)
        assert.equal(
            getPlayerSync(home.playerId).totalStaminaUsed,
            storedQuest.staminaCost,
        )
    } finally {
        await closeProductionHome(home)
    }
})

for (const [label, participant, isHost] of [
    ["host", host, true],
    ["guest", guest, false],
]) {
    test(`production /start rejects a finalized restart for ${label} without duplicate rewards`, async () => {
        let finalized = false
        let home
        try {
            home = await openProductionHome(
                `finalized-${label}`,
                participant,
                isHost,
                { verify: async () => ({ ok: true, isHost }) },
                {
                    startBattle: (_input, battle) => ({
                        ok: true,
                        value: { ...battle, finalized },
                    }),
                },
            )
            const started = await home.app.inject({
                method: "POST",
                url: "/start",
                payload: startPayload(participant.viewerId, `finalized-${label}-first`),
            })
            assert.equal(started.statusCode, 200, started.body)
            const finished = await home.app.inject({
                method: "POST",
                url: "/finish",
                payload: finishPayload(participant.viewerId, `finalized-${label}-first`),
            })
            assert.equal(finished.statusCode, 200, finished.body)
            finalized = true
            grantInventoryFixtureItemSync(home.playerId, productionQuest.ticketId, 1)
            const settledOnce = observableSettlementState(home.db, home.playerId)
            const clearedHistory = settledOnce.questHistory.filter(row => row.multi_clear_count > 0)
            assert.equal(clearedHistory.length, 1, "统一门 seed 行不参与结算口径")
            assert.ok(settledOnce.inventory.length > 0)

            const restarted = await home.app.inject({
                method: "POST",
                url: "/start",
                payload: startPayload(participant.viewerId, `finalized-${label}-second`),
            })
            assert.equal(restarted.statusCode, 400, restarted.body)
            assert.deepEqual(observableSettlementState(home.db, home.playerId), settledOnce)
        } finally {
            await closeProductionHome(home)
        }
    })
}

test("production /start atomically occupies an empty SQLite active quest", async () => {
    const waiting = []
    let releaseStarts
    const bothAtHub = new Promise(resolve => { releaseStarts = resolve })
    let home
    try {
        home = await openProductionHome(
            "concurrent-start",
            host,
            true,
            { verify: async () => ({ ok: true, isHost: true }) },
            {
                startBattle: (input, battle) => new Promise(resolve => {
                    waiting.push({ input: structuredClone(input), resolve, battle })
                    if (waiting.length === 2) releaseStarts()
                }),
            },
        )
        grantInventoryFixtureItemSync(home.playerId, productionQuest.ticketId, 1)
        const firstPending = home.app.inject({
            method: "POST",
            url: "/start",
            payload: startPayload(host.viewerId, "concurrent-start-a"),
        })
        const secondPending = home.app.inject({
            method: "POST",
            url: "/start",
            payload: startPayload(host.viewerId, "concurrent-start-b"),
        })
        await bothAtHub
        for (const pending of waiting) pending.resolve({ ok: true, value: pending.battle })
        const responses = await Promise.all([firstPending, secondPending])
        assert.deepEqual(responses.map(response => response.statusCode).sort(), [200, 400])
        assert.equal(getPlayerSync(home.playerId).totalStaminaUsed, 0)
        assert.equal(getPlayerItemSync(home.playerId, productionQuest.ticketId), 1)
        assert.ok([
            "concurrent-start-a",
            "concurrent-start-b",
        ].includes(getPlayerActiveQuestSync(home.playerId).playId))
    } finally {
        await closeProductionHome(home)
    }
})

test("production /finish consumes one SQLite settlement after both requests pass the Hub barrier", async () => {
    const barrier = createSettlementBarrier()
    let home
    try {
        home = await openProductionHome("concurrent-finish", host, true, barrier.verifier)
        const playId = "concurrent-finish"
        const started = await home.app.inject({ method: "POST", url: "/start", payload: startPayload(host.viewerId, playId) })
        assert.equal(started.statusCode, 200, started.body)
        const payload = finishPayload(host.viewerId, playId)
        const firstPending = home.app.inject({ method: "POST", url: "/finish", payload })
        const secondPending = home.app.inject({ method: "POST", url: "/finish", payload })

        await barrier.reached
        assert.deepEqual(barrier.calls(), [0, 1].map(() => ({
            nodeSessionId: host.nodeSessionId,
            viewerId: host.viewerId,
            roomNumber,
            battleSessionId,
            coordinatorOrigin: "remote",
        })), "两个请求必须都在 SQLite 结算前读到同一 active quest")

        barrier.release(0)
        const first = await firstPending
        assert.equal(first.statusCode, 200, first.body)
        const settledOnce = observableSettlementState(home.db, home.playerId)
        assert.equal(settledOnce.activeQuest.length, 0)
        const clearedHistory = settledOnce.questHistory.filter(row => row.multi_clear_count > 0)
        assert.equal(clearedHistory.length, 1, "统一门 seed 行不参与结算口径")
        assert.equal(clearedHistory[0].multi_clear_count, 1)
        assert.equal(settledOnce.missionFacts[0].multi_clear_count, 1)
        assert.ok(settledOnce.inventory.length > 0, "真实奖励必须落入库存")

        barrier.release(1)
        const second = await secondPending
        assert.equal(second.statusCode, 400, second.body)
        assert.match(second.body, /active quest|settled|finish/i)
        assert.deepEqual(
            observableSettlementState(home.db, home.playerId),
            settledOnce,
            "重复 finish 不得产生库存、履历、任务、邮件或其他玩家写入",
        )
    } finally {
        await closeProductionHome(home)
    }
})

test("production /finish retries local rollback against the retained Hub fact", async () => {
    const store = new BattleFactStore({ createBattleSessionId: () => battleSessionId })
    store.startBattle({ roomNumber, host, participants: [host] })
    const getBattleStatus = input => Promise.resolve(store.getBattleStatus(input))
    const verifier = new MultiSettlementVerifier({ getBattleStatus })
    let home
    try {
        home = await openProductionHome(
            "retained-fact-retry",
            host,
            true,
            verifier,
            {
                startBattle: input => getBattleStatus({ ...input, battleSessionId }),
                finalizeBattle: getBattleStatus,
            },
        )
        const playId = "retained-fact-retry"
        const started = await home.app.inject({
            method: "POST",
            url: "/start",
            payload: startPayload(host.viewerId, playId),
        })
        assert.equal(started.statusCode, 200, started.body)

        assert.equal(store.markFinalized({
            participant: host,
            roomNumber,
            battleSessionId,
        }).ok, true)
        store.releaseRoom(roomNumber)
        const beforeFinish = observableSettlementState(home.db, home.playerId)
        home.db.exec(`
            CREATE TRIGGER reject_multi_active_quest_delete
            BEFORE DELETE ON players_active_quests
            WHEN OLD.player_id = ${home.playerId}
            BEGIN SELECT RAISE(ABORT, 'forced multi settlement rollback'); END;
        `)

        const first = await home.app.inject({
            method: "POST",
            url: "/finish",
            payload: finishPayload(host.viewerId, playId),
        })
        assert.equal(first.statusCode, 500, first.body)
        assert.deepEqual(
            observableSettlementState(home.db, home.playerId),
            beforeFinish,
            "本地删除失败必须回滚奖励、库存、履历、任务和邮件写入",
        )
        assert.equal((await getBattleStatus({
            participant: host,
            roomNumber,
            battleSessionId,
        })).ok, true, "Hub finalized fact must remain available after local rollback")

        home.db.exec("DROP TRIGGER reject_multi_active_quest_delete")
        const retried = await home.app.inject({
            method: "POST",
            url: "/finish",
            payload: finishPayload(host.viewerId, playId),
        })
        assert.equal(retried.statusCode, 200, retried.body)
        assert.equal(getPlayerActiveQuestSync(home.playerId), null)
        assert.equal((await getBattleStatus({
            participant: host,
            roomNumber,
            battleSessionId,
        })).ok, true, "successful local settlement must not consume the retained Hub fact")
    } finally {
        await closeProductionHome(home)
    }
})

test("production /finish uses fresh player balances after the Hub await", async () => {
    const barrier = createSettlementBarrier(1)
    let home
    try {
        home = await openProductionHome("fresh-finish", host, true, barrier.verifier)
        const playId = "fresh-finish"
        const started = await home.app.inject({
            method: "POST",
            url: "/start",
            payload: startPayload(host.viewerId, playId, { use_boost_point: true }),
        })
        assert.equal(started.statusCode, 200, started.body)
        const pending = home.app.inject({
            method: "POST",
            url: "/finish",
            payload: finishPayload(host.viewerId, playId),
        })
        await barrier.reached
        const beforeMutation = getPlayerSync(home.playerId)
        updatePlayerSync({
            id: home.playerId,
            freeMana: beforeMutation.freeMana + 500,
            expPool: beforeMutation.expPool + 700,
            boostPoint: beforeMutation.boostPoint + 2,
        })
        const freshBeforeFinish = getPlayerSync(home.playerId)
        barrier.release(0)
        const finished = await pending
        assert.equal(finished.statusCode, 200, finished.body)
        const after = getPlayerSync(home.playerId)
        assert.equal(after.freeMana, freshBeforeFinish.freeMana + 40)
        assert.equal(after.expPool, freshBeforeFinish.expPool + 180)
        assert.equal(after.boostPoint, freshBeforeFinish.boostPoint - 1)
    } finally {
        await closeProductionHome(home)
    }
})

test("production /load preserves a remote active quest when no local room exists", async () => {
    let home
    let loadApp
    try {
        home = await openProductionHome(
            "remote-load",
            host,
            true,
            { verify: async () => ({ ok: true, isHost: true }) },
        )
        const playId = "remote-load-active"
        const started = await home.app.inject({
            method: "POST",
            url: "/start",
            payload: startPayload(host.viewerId, playId),
        })
        assert.equal(started.statusCode, 200, started.body)
        home.db.prepare(`
            INSERT INTO sessions (token, account_id, expires, type)
            VALUES (?, ?, ?, 2)
        `).run(
            String(host.viewerId),
            home.accountId,
            new Date("2099-12-31T23:59:59.000Z").toISOString(),
        )

        loadApp = Fastify({ logger: false })
        loadApp.addContentTypeParser(
            "application/x-www-form-urlencoded",
            { parseAs: "string" },
            (_request, body, done) => done(null, unpack(Buffer.from(body, "base64"))),
        )
        loadApp.addHook("onSend", (_request, reply, payload, done) => {
            if (String(reply.getHeader("content-type")).includes("application/x-msgpack")) {
                done(null, pack(payload).toString("base64"))
                return
            }
            done(null, payload)
        })
        await loadApp.register(cnLoadRoutes, {
            assetProvider: { mode: "client-owned" },
            multiMode: "client",
        })
        await loadApp.ready()
        const loaded = await loadApp.inject({
            method: "POST",
            url: "/load",
            headers: {
                "content-type": "application/x-www-form-urlencoded",
                res_ver: "1.4.54",
            },
            payload: pack({
                viewer_id: host.viewerId,
                keychain: host.viewerId,
                device_id: 1,
                device_token: "remote-load-device",
            }).toString("base64"),
        })
        assert.equal(loaded.statusCode, 200, loaded.body)
        assert.equal(getPlayerActiveQuestSync(home.playerId).battleSessionId, battleSessionId)
        assert.deepEqual(
            unpack(Buffer.from(loaded.body, "base64")).data.unfinished_multi_quest_list,
            [{ play_id: playId, continue_count: 0 }],
        )
    } finally {
        if (loadApp) await loadApp.close()
        await closeProductionHome(home)
    }
})

test("production /abort uses coordinator authority when no local room exists", async () => {
    let home
    try {
        home = await openProductionHome(
            "remote-abort-route",
            host,
            true,
            { verify: async () => ({ ok: true, isHost: true }) },
        )
        const playId = "remote-abort-route"
        const started = await home.app.inject({
            method: "POST",
            url: "/start",
            payload: startPayload(host.viewerId, playId),
        })
        assert.equal(started.statusCode, 200, started.body)
        const aborted = await home.app.inject({
            method: "POST",
            url: "/abort",
            payload: {
                viewer_id: host.viewerId,
                quest_id: productionQuest.questId,
                category: productionQuest.category,
                room_number: roomNumber,
                play_id: playId,
            },
        })
        assert.equal(aborted.statusCode, 200, aborted.body)
        assert.equal(getPlayerActiveQuestSync(home.playerId), null)
        assert.equal(getPlayerItemSync(home.playerId, productionQuest.ticketId), 1)
        assert.equal(
            home.coordinatorCalls.some(call => call.roomNumber === roomNumber),
            true,
        )
    } finally {
        await closeProductionHome(home)
    }
})

for (const [label, participant, isHost] of [
    ["host", host, true],
    ["guest", guest, false],
]) {
    test(`production /abort keeps Hub untouched when ${label} SQLite rollback fails`, async () => {
        let home
        try {
            home = await openProductionHome(
                `abort-rollback-${label}`,
                participant,
                isHost,
                { verify: async () => ({ ok: true, isHost }) },
            )
            const playId = `abort-rollback-${label}`
            const started = await home.app.inject({
                method: "POST",
                url: "/start",
                payload: startPayload(participant.viewerId, playId),
            })
            assert.equal(started.statusCode, 200, started.body)
            const callsBeforeAbort = home.coordinatorCalls.length
            home.db.exec(`
                CREATE TRIGGER reject_multi_abort_delete
                BEFORE DELETE ON players_active_quests
                WHEN OLD.player_id = ${home.playerId}
                BEGIN SELECT RAISE(ABORT, 'forced multi abort rollback'); END;
            `)

            const failed = await home.app.inject({
                method: "POST",
                url: "/abort",
                payload: {
                    viewer_id: participant.viewerId,
                    quest_id: productionQuest.questId,
                    category: productionQuest.category,
                    room_number: roomNumber,
                    play_id: playId,
                },
            })
            assert.equal(failed.statusCode, 500, failed.body)
            assert.equal(home.coordinatorCalls.length, callsBeforeAbort)
            assert.notEqual(getPlayerActiveQuestSync(home.playerId), null)
            assert.equal(getPlayerItemSync(home.playerId, productionQuest.ticketId), isHost ? 0 : 1)

            home.db.exec("DROP TRIGGER reject_multi_abort_delete")
            const retried = await home.app.inject({
                method: "POST",
                url: "/abort",
                payload: {
                    viewer_id: participant.viewerId,
                    quest_id: productionQuest.questId,
                    category: productionQuest.category,
                    room_number: roomNumber,
                    play_id: playId,
                },
            })
            assert.equal(retried.statusCode, 200, retried.body)
            assert.equal(home.coordinatorCalls.length, callsBeforeAbort + 1)
            assert.equal(getPlayerActiveQuestSync(home.playerId), null)
            assert.equal(getPlayerItemSync(home.playerId, productionQuest.ticketId), 1)
        } finally {
            home?.db.exec("DROP TRIGGER IF EXISTS reject_multi_abort_delete")
            await closeProductionHome(home)
        }
    })

    test(`production /abort commits ${label} cleanup once when Hub is unavailable`, async () => {
        let home
        try {
            home = await openProductionHome(
                `abort-hub-unavailable-${label}`,
                participant,
                isHost,
                { verify: async () => ({ ok: true, isHost }) },
                { abortBattle: async () => ({ ok: false, error: "HUB_UNAVAILABLE" }) },
            )
            const playId = `abort-hub-unavailable-${label}`
            const started = await home.app.inject({
                method: "POST",
                url: "/start",
                payload: startPayload(participant.viewerId, playId),
            })
            assert.equal(started.statusCode, 200, started.body)
            const callsBeforeAbort = home.coordinatorCalls.length
            const payload = {
                viewer_id: participant.viewerId,
                quest_id: productionQuest.questId,
                category: productionQuest.category,
                room_number: roomNumber,
                play_id: playId,
            }

            const aborted = await home.app.inject({ method: "POST", url: "/abort", payload })
            assert.equal(aborted.statusCode, 200, aborted.body)
            assert.equal(getPlayerActiveQuestSync(home.playerId), null)
            assert.equal(getPlayerItemSync(home.playerId, productionQuest.ticketId), 1)
            assert.equal(home.coordinatorCalls.length, callsBeforeAbort + 1)

            const repeated = await home.app.inject({ method: "POST", url: "/abort", payload })
            assert.equal(repeated.statusCode, 400, repeated.body)
            assert.equal(getPlayerItemSync(home.playerId, productionQuest.ticketId), 1)
            assert.equal(home.coordinatorCalls.length, callsBeforeAbort + 1)
        } finally {
            await closeProductionHome(home)
        }
    })
}

for (const corruption of ["missing", "battle-session-mismatch", "coordinator-origin-mismatch"]) {
    test(`production /finish fails closed when SQLite active quest is ${corruption}`, async () => {
        let home
        try {
            home = await openProductionHome(corruption, host, true, {
                verify: async () => ({ ok: true, isHost: true }),
            })
            const playId = `finish-${corruption}`
            const started = await home.app.inject({ method: "POST", url: "/start", payload: startPayload(host.viewerId, playId) })
            assert.equal(started.statusCode, 200, started.body)
            if (corruption === "missing") {
                home.db.prepare("DELETE FROM players_active_quests WHERE player_id = ?").run(home.playerId)
            } else if (corruption === "battle-session-mismatch") {
                home.db.prepare(`
                    UPDATE players_active_quests SET battle_session_id = 'forged-battle'
                    WHERE player_id = ?
                `).run(home.playerId)
            } else {
                home.db.prepare(`
                    UPDATE players_active_quests SET coordinator_origin = 'local'
                    WHERE player_id = ?
                `).run(home.playerId)
            }
            const before = observableSettlementState(home.db, home.playerId)
            const finished = await home.app.inject({
                method: "POST",
                url: "/finish",
                payload: finishPayload(host.viewerId, playId),
            })
            assert.equal(finished.statusCode, 400, finished.body)
            assert.deepEqual(observableSettlementState(home.db, home.playerId), before)
        } finally {
            await closeProductionHome(home)
        }
    })
}

test("multi routes verify Hub state before opening local write transactions", () => {
    const routeSource = fs.readFileSync(
        path.join(__dirname, "../src/multi/http/battle.ts"),
        "utf8",
    )
    const orchestratorSource = fs.readFileSync(
        path.join(__dirname, "../src/multi/settlement/orchestrator.ts"),
        "utf8",
    )
    const availability = routeSource.indexOf("context.questAvailability.check(category, quest_id)")
    const roomStatus = routeSource.indexOf("context.coordinator.getRoomStatus(", availability)
    const battleStart = routeSource.indexOf("context.coordinator.startBattle(", roomStatus)
    const entryTransaction = routeSource.indexOf("runStartEntryTransaction({", battleStart)
    const settlementPreparation = routeSource.indexOf("await prepareMultiplayerSettlement({")
    const settlementOrchestration = routeSource.indexOf("runMultiplayerSettlementOrchestration(")
    const settlementVerification = orchestratorSource.indexOf("context.settlementVerifier.verify(")
    const settlementFinalization = orchestratorSource.indexOf("context.coordinator.finalizeBattle(")
    const settlementTransaction = orchestratorSource.indexOf("runMultiActiveQuestSettlementTransaction(")

    assert.ok(availability >= 0)
    assert.ok(roomStatus > availability)
    assert.ok(battleStart > roomStatus)
    assert.ok(entryTransaction > battleStart)
    assert.ok(settlementPreparation >= 0 && settlementPreparation < settlementOrchestration)
    assert.ok(settlementVerification >= 0 && settlementVerification < settlementFinalization)
    assert.ok(settlementFinalization < settlementTransaction)
    assert.doesNotMatch(routeSource, /runMultiActiveQuestSettlementTransaction\(/)
    assert.match(routeSource, /battleSessionId:\s*battle\.value\.battleSessionId/)
    assert.doesNotMatch(routeSource, /consumeParticipantFinalizedBattle/)
})

test("multi finish delegates preparation, settlement writes, and response projection", () => {
    const routeSource = fs.readFileSync(
        path.join(__dirname, "../src/multi/http/battle.ts"),
        "utf8",
    )
    const orchestratorSource = fs.readFileSync(
        path.join(__dirname, "../src/multi/settlement/orchestrator.ts"),
        "utf8",
    )
    const responseSource = fs.readFileSync(
        path.join(__dirname, "../src/multi/settlement/response.ts"),
        "utf8",
    )
    const finishRouteSource = routeSource.slice(
        routeSource.indexOf("// ---- finish ----"),
        routeSource.indexOf("// ---- abort ----"),
    )

    const preparation = finishRouteSource.indexOf("await prepareMultiplayerSettlement({")
    const orchestration = finishRouteSource.indexOf("runMultiplayerSettlementOrchestration(")
    assert.ok(preparation >= 0 && orchestration > preparation)
    assert.match(finishRouteSource, /projectMultiplayerFinishResponse\(/)
    assert.doesNotMatch(finishRouteSource, /getQuestFromCategorySync/)
    assert.doesNotMatch(finishRouteSource, /validateMultiFinishRequest/)
    assert.doesNotMatch(finishRouteSource, /settlementVerifier\.verify/)
    assert.doesNotMatch(finishRouteSource, /coordinator\.finalizeBattle/)
    assert.doesNotMatch(finishRouteSource, /const executeFinishWrites/)
    assert.doesNotMatch(finishRouteSource, /givePlayerScoreRewardsSync/)
    assert.doesNotMatch(finishRouteSource, /const responseData/)

    assert.match(orchestratorSource, /export async function prepareMultiplayerSettlement/)
    assert.match(orchestratorSource, /export function runMultiplayerSettlementOrchestration/)
    assert.match(orchestratorSource, /runMultiActiveQuestSettlementTransaction\(/)
    assert.match(orchestratorSource, /const player = getPlayerSync\(input\.playerId\)/)
    assert.match(responseSource, /export async function projectMultiplayerFinishResponse/)
    assert.match(responseSource, /composeMissionSettlementResponse\(/)
    assert.doesNotMatch(responseSource, /getPlayerMailCountSync/)
    assert.doesNotMatch(responseSource, /buildFinishFollowInfo/)
})

test("production /finish preserves the equipped degree when rank changes", async () => {
    let home
    try {
        home = await openProductionHome(
            "b2-degree-projection",
            host,
            true,
            { verify: async () => ({ ok: true, isHost: true }) },
        )
        const playId = "b2-degree-projection"
        const equippedDegreeId = 61020
        assert.equal(givePlayerDegreeSync(home.playerId, equippedDegreeId), true)
        updatePlayerSync({
            id: home.playerId,
            degreeId: equippedDegreeId,
            rankPoint: 95,
        })
        const started = await home.app.inject({
            method: "POST",
            url: "/start",
            payload: startPayload(host.viewerId, playId),
        })
        assert.equal(started.statusCode, 200, started.body)

        const finished = await home.app.inject({
            method: "POST",
            url: "/finish",
            payload: finishPayload(host.viewerId, playId),
        })
        assert.equal(finished.statusCode, 200, finished.body)
        const userInfo = JSON.parse(finished.body).data.user_info
        assert.notEqual(userInfo.rank_point, 95)
        assert.notEqual(getRankDegree(userInfo.rank_point), equippedDegreeId)
        assert.equal(userInfo.degree_id, equippedDegreeId)
        assert.equal(getPlayerSync(home.playerId).degreeId, equippedDegreeId)
    } finally {
        await closeProductionHome(home)
    }
})
