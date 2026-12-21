import {env} from "#src/core/env.mts";
import * as logs from "#src/core/logs.mts";
import {toError} from "#src/core/try-catch.mts";
import {dateToString, daysSince} from "#src/core/util.mts";
import {dateString} from "#src/core/types.mts";
import {
    getGlobalField,
    getUserData,
    globalFields,
    setGlobalField,
    setUserField,
    userField,
    userFields
} from "#src/modules/localStorage.mts";
import wordleReminder from "#src/modules/wordleReminder.mts";
import wordlePlayStatus from "#src/modules/wordlePlayStatus.mts";

type Envelope = { id: string, type: string, payload: any };

const RECONNECT_DELAY_MS = 3000;
const MAX_RECONNECT_DELAY_MS = 60000;
const MAX_MESSAGE_LENGTH = 10_000;
let socket: WebSocket | undefined;

function send(envelope: Envelope) {
    if (socket?.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify(envelope));
}

// Everything from the Wordle server is checked before use: the player id ends up in a storage file name
const isDiscordId = (id: unknown): id is string => typeof id === "string" && /^\d{17,20}$/.test(id);
const isGuessCount = (n: unknown) => typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= 6;

async function handleMessage(raw: string) {
    if (raw.length > MAX_MESSAGE_LENGTH) {
        await logs.logWarning("Ignored an oversized wordle bridge message.");
        return;
    }

    let envelope: Envelope;
    try {
        envelope = JSON.parse(raw);
    } catch (error) {
        await logs.logError("parsing wordle bridge message", toError(error));
        return;
    }

    const payload = envelope?.payload;
    const invalid = !isDiscordId(payload?.discordId)
        || (envelope.type === "game_finished"
            && (typeof payload.finished !== "boolean" || !isGuessCount(payload.guesses)));
    if (invalid) {
        await logs.logWarning("Ignored an invalid wordle bridge message.");
        // Still acknowledged, or the server would resend it forever and hold up every result behind it
        if (envelope?.type === "game_finished") send({id: envelope.id, type: "ack", payload: {}});
        return;
    }

    switch (envelope.type) {
        case "get_streak": {
            const {discordId} = envelope.payload;
            send({
                id: envelope.id,
                type: "streak_data",
                payload: {
                    discordId,
                    playerStreak: (getUserData(discordId) ?? {})[userFields.Wordle.Streak] ?? 0,
                    serverStreak: getGlobalField(globalFields.Wordle.ServerStreak) ?? 0,
                }
            });
        } break;

        case "game_finished": {
            const {discordId, guesses, finished} = envelope.payload;
            await recordGameFinished(discordId, guesses, finished);
            send({id: envelope.id, type: "ack", payload: {}});
            await wordlePlayStatus.announceFinished(discordId);
        } break;

        // A newly completed row, fire-and-forget from the server (no ack) - refreshes the "is playing" board image
        case "player_moved": {
            void wordlePlayStatus.announceProgress(envelope.payload.discordId);
        } break;
    }
}

type wordleKeys = keyof typeof userFields.Wordle;

// Launch day of wordle tracking, used to backfill FirstPlayed for veterans who predate that field
const WORDLE_PARTICIPATION_EPOCH = "05-01-2026" as dateString;

async function recordGameFinished(discordId: string, guesses: number, finished: boolean) {
    const score = finished ? String(guesses) : "X";
    const field = userFields.Wordle[(`Solves${score}`) as wordleKeys] as userField;

    const data = getUserData(discordId) ?? {};

    if (!data[userFields.Wordle.FirstPlayed]) {
        const hasPriorPlays = Object.values(userFields.Wordle)
            .filter(f => f.startsWith("wordle.solves_"))
            .some(f => (data[f as userField] ?? 0) > 0);
        const firstPlayed = hasPriorPlays
            ? WORDLE_PARTICIPATION_EPOCH
            : dateToString(new Date(Date.now() - 86400000)); // New players backdate to yesterday, existing ones anchor to launch day
        await setUserField(discordId, userFields.Wordle.FirstPlayed, firstPlayed);
    }

    const solves = data[field] ?? 0;
    await setUserField(discordId, field, solves + 1);
    await setUserField(discordId, userFields.Wordle.LastScore, finished ? guesses : 0);
    await setUserField(discordId, userFields.Wordle.Scores, [...(data[userFields.Wordle.Scores] ?? []), finished ? guesses : 0]);

    const previousStreak = data[userFields.Wordle.Streak] ?? 0;
    const lastPlayed = data[userFields.Wordle.LastPlayed];

    // A win continues the streak if played within the last 2 days, else restarts it at 1. A loss breaks it to 0.
    const streak = finished ? (daysSince(lastPlayed) <= 2 ? previousStreak + 1 : 1) : 0;
    await setUserField(discordId, userFields.Wordle.Streak, streak);
    await setUserField(discordId, userFields.Wordle.LongestStreak,
        Math.max(Number(data[userFields.Wordle.LongestStreak] ?? 0), Number(previousStreak), streak));
    await setUserField(discordId, userFields.Wordle.LastPlayed, dateToString(new Date()));

    void wordleReminder.handleSolved(discordId);

    // Server streak advances once per calendar day, not once per game.
    const serverLastPlayed = getGlobalField(globalFields.Wordle.ServerLastPlayed);
    const serverDaysSince = serverLastPlayed ? daysSince(serverLastPlayed) : Infinity;
    if (serverDaysSince !== 0) {
        const serverStreak = getGlobalField(globalFields.Wordle.ServerStreak) ?? 0;
        await setGlobalField(globalFields.Wordle.ServerStreak, serverDaysSince <= 2 ? serverStreak + 1 : 1);
        await setGlobalField(globalFields.Wordle.ServerLastPlayed, dateToString(new Date()));
    }

    const before = getGlobalField(globalFields.Wordle.GamesTracked) ?? 0;
    await setGlobalField(globalFields.Wordle.GamesTracked, before + 1);
}

let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
let failedAttempts = 0;

// Both "close" and "error" land here. Node 20's experimental WebSocket can fire only "error" (no "close") when a
// connection attempt fails, e.g. after a network drop - so relying on "close" alone left the bridge dead for good.
// Retries back off from 3s up to 1 minute while the server stays unreachable
function scheduleReconnect(ws?: WebSocket) {
    if (ws && socket !== ws) return; // stale socket from an earlier attempt
    socket = undefined;
    if (reconnectTimer) return;
    const delay = Math.min(RECONNECT_DELAY_MS * 2 ** Math.min(failedAttempts, 5), MAX_RECONNECT_DELAY_MS);
    reconnectTimer = setTimeout(() => {
        reconnectTimer = undefined;
        connect();
    }, delay);
}

// Only the first failure of an outage is logged (it pings Developer); the rest stay quiet until the bridge reconnects
function reportFailure(error: Error) {
    failedAttempts++;
    if (failedAttempts === 1) void logs.logError("wordle bridge socket", error);
}

function connect() {
    const url = env.WORDLE_WS_URL;
    const token = env.WORDLE_WS_TOKEN;
    if (!url || !token) {
        void logs.logWarning("WORDLE_WS_URL/WORDLE_WS_TOKEN not set, wordle bridge disabled.");
        return;
    }

    let ws: WebSocket;
    try {
        ws = new WebSocket(url);
    } catch (error) {
        reportFailure(toError(error));
        scheduleReconnect();
        return;
    }
    socket = ws;

    ws.addEventListener("open", () => {
        const retries = failedAttempts;
        failedAttempts = 0;
        void logs.logMessage(retries > 0
            ? `🪢 Reconnected to Wordle server after ${retries} failed attempt${retries === 1 ? "" : "s"}.`
            : "🪢 Connected to Wordle server.");
        send({id: "", type: "auth", payload: {token}});
    });

    ws.addEventListener("message", (event) => {
        void handleMessage(String(event.data));
    });

    // Calling close() on a socket that is still connecting makes Node's WebSocket fire "error" again synchronously,
    // which used to re-enter the error handler until the stack overflowed (queueing thousands of error logs).
    // Each socket now goes down once, whichever of "close"/"error" comes first, and only opened sockets get closed
    let opened = false;
    let down = false;
    ws.addEventListener("open", () => { opened = true; });

    const goDown = (error?: Error) => {
        if (down) return;
        down = true;
        if (ws.readyState === WebSocket.OPEN) {
            try { ws.close(); } catch { /* already closing */ }
        }
        if (socket !== ws) return; // stale socket from an earlier attempt
        if (error || !opened) reportFailure(error ?? new Error("Connection closed before it was established"));
        scheduleReconnect(ws);
    };

    ws.addEventListener("close", () => goDown());
    ws.addEventListener("error", (event) => goDown(toError((event as any).error ?? new Error("Unknown socket error"))));
}

async function init(_storageReady: void) {
    connect();
}

export default {init, name: () => "wordleBridge"};
