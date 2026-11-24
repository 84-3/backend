const express = require("express");
const {
    select,
    selectAll,
    insert,
    upsert,
    remove,
    requireConfiguration
} = require("../lib/supabase");
const { getFile } = require("../github");

const router = express.Router();
const USERS_PATH = "data/users.json";
const POLL_LIMIT = 250;
const AUTH_CACHE_MS = 30_000;
const EVENT_RETENTION_MS = 24 * 60 * 60 * 1000;

let initPromise = null;
let allowedCache = { expiresAt: 0, users: new Set() };

function normalizeUsername(value) {
    return String(value || "").trim().toLowerCase();
}

function validateSupabaseConfiguration() {
    // Shared with lib/supabase.js so every route reports the same problem.
    requireConfiguration();
}

async function initDatabase() {
    if (!initPromise) {
        initPromise = (async () => {
            validateSupabaseConfiguration();

            // Probe both tables once. A project missing the schema then fails
            // here with a readable message instead of on the first player
            // update, and the result is cached for the process lifetime.
            await select("user_states", { columns: "username", limit: 1 });
            await select("sync_events", { columns: "id", limit: 1 });
        })().catch(error => {
            initPromise = null;
            throw error;
        });
    }

    return initPromise;
}

async function getAuthorizedUsers() {
    const now = Date.now();
    if (allowedCache.expiresAt > now) return allowedCache.users;

    const file = await getFile(USERS_PATH);
    const data = JSON.parse(file.content);
    const users = Array.isArray(data.users) ? data.users : [];
    const normalized = new Set(users.map(normalizeUsername).filter(Boolean));
    allowedCache = { expiresAt: now + AUTH_CACHE_MS, users: normalized };
    return normalized;
}

async function requireAuthorized(req, res, next) {
    try {
        const username = normalizeUsername(req.body?.username || req.query?.username);
        if (!username) return res.status(400).json({ error: "Username is required." });

        const users = await getAuthorizedUsers();
        if (!users.has(username)) return res.status(403).json({ error: "User is not authorized." });

        req.syncUsername = username;
        return next();
    } catch (error) {
        console.error("[Sync] Authorization check failed:", error);
        return res.status(503).json({ error: "Synchronization service unavailable." });
    }
}

function isPlainObject(value) {
    return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function sanitizeEffects(value) {
    if (!isPlainObject(value)) return {};
    const output = {};
    for (const [name, weight] of Object.entries(value)) {
        const numeric = Number(weight);
        if (name.length > 0 && name.length <= 100 && Number.isFinite(numeric) && numeric >= 0) {
            output[name] = numeric;
        }
    }
    return output;
}

function sanitizeCardName(value) {
    if (typeof value !== "string") return null;
    const name = value.trim();
    return !name || name.length > 100 || /[\r\n]/.test(name) ? null : name;
}

function sanitizeRankedCardMetadata(value) {
    if (!isPlainObject(value)) return null;
    const rawRank = Number(value.seasonRank ?? value.SeasonRank);
    const allowedRanks = new Set([13, 14, 15, 16, 17]);
    const seasonRank = Number.isFinite(rawRank) && allowedRanks.has(Math.floor(rawRank))
        ? Math.floor(rawRank)
        : 13;
    const normalizeCount = raw => {
        const numeric = Number(raw);
        return Number.isFinite(numeric) ? Math.floor(Math.max(0, Math.min(1_000_000, numeric))) : 0;
    };
    return {
        seasonRank,
        wins: normalizeCount(value.wins ?? value.Wins),
        losses: normalizeCount(value.losses ?? value.Losses)
    };
}

function sanitizeVisualSettings(value) {
    if (!isPlainObject(value)) return { showOGStyle: false, winstreakEnabled: false, winstreakValue: "" };
    const rawWinstreak = value.winstreakValue == null ? "" : String(value.winstreakValue);
    if (rawWinstreak.length > 64) throw new Error("Winstreak text is too long.");
    const numericWinstreak = /^\s*[+-]?\d+\s*$/.test(rawWinstreak)
        ? String(Math.floor(Math.max(0, Math.min(1_000_000, Number(rawWinstreak)))))
        : rawWinstreak;
    return {
        showOGStyle: value.showOGStyle === true,
        winstreakEnabled: value.winstreakEnabled === true,
        winstreakValue: numericWinstreak
    };
}

function sanitizePlayerCards(value) {
    let source = value;
    for (let attempt = 0; attempt < 2 && typeof source === "string"; attempt += 1) {
        try { source = JSON.parse(source); } catch { return {}; }
    }
    if (!isPlainObject(source)) return {};

    const cardSource = isPlainObject(source.cards)
        ? source.cards
        : (isPlainObject(source.values) ? source.values : source);
    const output = {};
    for (const [name, priority] of Object.entries(cardSource)) {
        if (["__sfxdarei", "cards", "values"].includes(name)) continue;
        const safeName = sanitizeCardName(name);
        const numeric = Number(priority);
        if (safeName && Number.isFinite(numeric) && numeric >= 0) output[safeName] = numeric;
    }

    const metadata = isPlainObject(source.__sfxdarei)
        ? source.__sfxdarei
        : (isPlainObject(source.metadata) ? source.metadata : null);
    if (metadata) {
        const ranked = sanitizeRankedCardMetadata(metadata.rankedPlayerCard ?? metadata.ranked_player_card);
        output.__sfxdarei = {
            version: 2,
            enabled: metadata.enabled === true,
            current: sanitizeCardName(metadata.current),
            ...(ranked ? { rankedPlayerCard: ranked } : {})
        };
    }
    return output;
}

function sanitizeString(value, maxLength = 100) {
    if (value === null || value === undefined || value === "") return null;
    const text = String(value);
    if (text.length > maxLength) throw new Error("Value is too long.");
    return text;
}

function sanitizeUpdate(type, value) {
    if (type === "scoreEffects") return sanitizeEffects(value);
    if (type === "playerCards") return sanitizePlayerCards(value);
    if (type === "visualSettings") return sanitizeVisualSettings(value);
    if (type === "scoreEffect") return sanitizeString(value);

    if (["level", "nametag", "playerCard", "jersey", "nextScoreEffect"].includes(type)) {
        let text = sanitizeString(value);
        if (type === "level" && text && /^\s*[+-]?\d+\s*$/.test(text)) {
            text = String(Math.floor(Math.max(0, Math.min(1_000_000, Number(text)))));
        }
        if (type === "nextScoreEffect" && !text) throw new Error("Invalid next score effect.");
        return text;
    }
    throw new Error("Unsupported sync type.");
}

function decodeState(row) {
    let scoreEffects = {};
    let playerCards = {};
    try { scoreEffects = JSON.parse(row.score_effects || "{}"); } catch { scoreEffects = {}; }
    try { playerCards = JSON.parse(row.player_cards || "{}"); } catch { playerCards = {}; }
    let visualSettings = {};
    try { visualSettings = JSON.parse(row.visual_settings || "{}"); } catch { visualSettings = {}; }

    if (Object.keys(playerCards).length === 0 && typeof row.player_card === "string" && row.player_card !== "") {
        playerCards[row.player_card] = 100;
    }

    return {
        username: row.username,
        scoreEffects: sanitizeEffects(scoreEffects),
        nextScoreEffect: row.next_score_effect || null,
        level: row.level || null,
        nametag: row.nametag || null,
        playerCard: row.player_card || null,
        playerCards: sanitizePlayerCards(playerCards),
        visualSettings: sanitizeVisualSettings(visualSettings),
        jersey: row.jersey || null,
        updatedAt: row.updated_at,
        lastSeen: row.last_seen
    };
}

function encodeEvent(row) {
    let value = row.value;
    if (["scoreEffects", "playerCards", "visualSettings"].includes(row.type)) {
        try { value = JSON.parse(value || "{}"); } catch { value = {}; }
    }
    return { id: String(row.id), username: row.username, type: row.type, value, createdAt: row.created_at };
}

async function cleanupOldEvents() {
    const cutoff = Date.now() - EVENT_RETENTION_MS;
    try {
        await remove("sync_events", { filters: { created_at: `lt.${cutoff}` } });
    } catch (error) {
        console.warn("[Sync] Event cleanup failed:", error.message);
    }
}

function scopeFilters(req) {
    // The Roblox client partitions events by place and job. Older callers send
    // neither, and then the filter is simply absent.
    const filters = {};
    const placeId = String(req.body?.place_id || req.query?.place_id || "").trim();
    const jobId = String(req.body?.job_id || req.query?.job_id || "").trim();
    if (placeId) filters.place_id = `eq.${placeId}`;
    if (jobId) filters.job_id = `eq.${jobId}`;
    return filters;
}

router.get("/state", requireAuthorized, async (req, res) => {
    try {
        await initDatabase();
        const authorizedUsers = await getAuthorizedUsers();
        const rows = await selectAll("user_states", {
            columns: "username,score_effects,next_score_effect,level,nametag,visual_settings,player_card,player_cards,jersey,updated_at,last_seen"
        });
        const states = rows
            .filter(row => authorizedUsers.has(normalizeUsername(row.username)))
            .map(decodeState);
        const cursorRows = await select("sync_events", {
            columns: "id",
            order: "id.desc",
            limit: 1
        });
        const cursor = cursorRows.length ? String(cursorRows[0].id) : null;
        return res.json({ states, cursor });
    } catch (error) {
        console.error("[Sync] GET state:", error);
        return res.status(503).json({ error: "Synchronization service unavailable." });
    }
});

router.get("/changes", requireAuthorized, async (req, res) => {
    try {
        await initDatabase();
        const authorizedUsers = await getAuthorizedUsers();
        const after = Number.parseInt(String(req.query.after || "0"), 10) || 0;
        const rows = await select("sync_events", {
            columns: "id,username,type,value,created_at",
            filters: { id: `gt.${after}`, ...scopeFilters(req) },
            order: "id.asc",
            limit: POLL_LIMIT
        });
        const events = rows
            .filter(row => authorizedUsers.has(normalizeUsername(row.username)))
            .map(encodeEvent);
        const cursor = rows.length ? String(rows[rows.length - 1].id) : String(after);
        return res.json({ events, cursor });
    } catch (error) {
        console.error("[Sync] GET changes:", error);
        return res.status(503).json({ error: "Synchronization service unavailable." });
    }
});

router.post("/update", requireAuthorized, async (req, res) => {
    try {
        await initDatabase();
        const type = String(req.body?.type || "").trim();
        const value = sanitizeUpdate(type, req.body?.value);
        const username = req.syncUsername;
        const now = Date.now();

        const stateRows = await select("user_states", {
            columns: "score_effects,next_score_effect,level,nametag,player_card,player_cards,jersey,visual_settings",
            filters: { username: `eq.${username}` },
            limit: 1
        });

        let scoreEffects = {};
        let nextScoreEffect = null;
        let level = null;
        let nametag = null;
        let playerCard = null;
        let playerCards = {};
        let jersey = null;
        let visualSettings = { showOGStyle: false, winstreakEnabled: false, winstreakValue: "" };

        if (stateRows.length) {
            const row = stateRows[0];
            try { scoreEffects = JSON.parse(row.score_effects || "{}"); } catch { scoreEffects = {}; }
            nextScoreEffect = row.next_score_effect || null;
            level = row.level || null;
            nametag = row.nametag || null;
            playerCard = row.player_card || null;
            try { playerCards = JSON.parse(row.player_cards || "{}"); } catch { playerCards = {}; }
            playerCards = sanitizePlayerCards(playerCards);
            if (Object.keys(playerCards).length === 0 && typeof playerCard === "string" && playerCard !== "") {
                playerCards[playerCard] = 100;
            }
            jersey = row.jersey || null;
            try { visualSettings = sanitizeVisualSettings(JSON.parse(row.visual_settings || "{}")); } catch { visualSettings = { showOGStyle: false, winstreakEnabled: false, winstreakValue: "" }; }
        }
        scoreEffects = sanitizeEffects(scoreEffects);

        if (type === "scoreEffects") {
            scoreEffects = value;
        } else if (type === "nextScoreEffect") {
            nextScoreEffect = value;
        } else if (type === "level") {
            level = value;
        } else if (type === "nametag") {
            nametag = value;
        } else if (type === "playerCard") {
            playerCard = value;
            if (Object.keys(playerCards).length === 0) playerCards = value ? { [value]: 100 } : {};
        } else if (type === "playerCards") {
            playerCards = value;
            const cardEntries = Object.entries(value).filter(([name, priority]) =>
                name !== "__sfxdarei" && typeof priority === "number" && Number.isFinite(priority) && priority >= 0
            );
            const metadata = isPlainObject(value.__sfxdarei) ? value.__sfxdarei : null;
            const declaredCurrent = sanitizeCardName(metadata?.current);
            playerCard = declaredCurrent && cardEntries.some(([name]) => name === declaredCurrent)
                ? declaredCurrent
                : (cardEntries.length > 0 ? cardEntries[0][0] : null);
        } else if (type === "jersey") {
            jersey = value;
        } else if (type === "visualSettings") {
            visualSettings = value;
        }

        await upsert("user_states", {
            username,
            score_effects: JSON.stringify(scoreEffects),
            next_score_effect: nextScoreEffect,
            level,
            nametag,
            player_card: playerCard,
            player_cards: JSON.stringify(playerCards),
            jersey,
            visual_settings: JSON.stringify(visualSettings),
            updated_at: now,
            last_seen: now
        }, { onConflict: "username" });

        const eventRow = {
            username,
            type,
            value: ["scoreEffects", "playerCards", "visualSettings"].includes(type)
                ? JSON.stringify(value)
                : value,
            created_at: now
        };

        const placeId = String(req.body?.place_id || "").trim();
        const jobId = String(req.body?.job_id || "").trim();
        if (placeId) eventRow.place_id = placeId;
        if (jobId) eventRow.job_id = jobId;

        await insert("sync_events", eventRow);

        if (Math.random() < 0.03) void cleanupOldEvents();
        return res.json({ success: true });
    } catch (error) {
        console.error("[Sync] POST update:", error);
        return res.status(400).json({ error: error.message || "Failed to synchronize update." });
    }
});

router.post("/heartbeat", requireAuthorized, async (req, res) => {
    try {
        await initDatabase();
        const now = Date.now();

        // Only last_seen is meant to move on an existing row. PostgREST merges
        // exactly the columns sent, so a minimal row is the closest match to
        // the old "ON CONFLICT DO UPDATE SET last_seen" statement.
        try {
            await upsert("user_states", {
                username: req.syncUsername,
                last_seen: now
            }, { onConflict: "username" });
        } catch (error) {
            if (!/null value|not-null/i.test(String(error?.message))) throw error;

            // Older schema without column defaults: send a full row instead.
            // The upsert then also resets the shared payload, so fall back to a
            // targeted insert only when the row is genuinely new.
            const existing = await select("user_states", {
                columns: "username",
                filters: { username: `eq.${req.syncUsername}` },
                limit: 1
            });

            if (existing.length === 0) {
                await insert("user_states", {
                    username: req.syncUsername,
                    score_effects: "{}",
                    next_score_effect: null,
                    player_card: null,
                    player_cards: "{}",
                    jersey: null,
                    visual_settings: "{}",
                    updated_at: now,
                    last_seen: now
                });
            }
        }

        return res.json({ success: true });
    } catch (error) {
        console.error("[Sync] POST heartbeat:", error);
        return res.status(503).json({ error: "Synchronization service unavailable." });
    }
});

router.post("/execution", requireAuthorized, async (req, res) => {
    try {
        await initDatabase();
        const executor = sanitizeString(req.body?.executor, 100);
        const device = sanitizeString(req.body?.device, 50);
        if (!executor || !device) {
            return res.status(400).json({ error: "Executor and device are required." });
        }
        await insert("execution_events", {
            username: req.syncUsername,
            executor,
            device,
            executed_at: Date.now()
        });
        return res.json({ success: true });
    } catch (error) {
        console.error("[Sync] POST execution:", error);
        return res.status(503).json({ error: "Failed to record execution." });
    }
});

module.exports = router;
