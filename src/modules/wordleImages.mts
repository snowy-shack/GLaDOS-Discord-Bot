import {AttachmentBuilder} from "discord.js";
import * as logs from "#src/core/logs.mts";
import {toError} from "#src/core/try-catch.mts";
import {env} from "#src/core/env.mts";

const WORDLE_IMAGE_BASE = "https://wordle.portalmod.net";

// Render takes ~2-3s and the API is allowed to fail - a missing image should never block a message from sending
async function fetchImage(path: string, query: URLSearchParams, name: string): Promise<AttachmentBuilder | null> {
    try {
        // Beta gets its own image-only token so it can't take over the /ws/bot bridge from prod - falls back to the shared one for prod
        const token = env.WORDLE_IMAGE_TOKEN ?? env.WORDLE_WS_TOKEN;
        const res = await fetch(`${WORDLE_IMAGE_BASE}${path}?${query}`, {headers: {Authorization: `Bearer ${token}`}});
        if (res.status === 404) return null;
        if (!res.ok) throw new Error(`Wordle image ${path} -> ${res.status}`);

        const buffer = Buffer.from(await res.arrayBuffer());
        return new AttachmentBuilder(buffer, {name});
    } catch (error) {
        await logs.logError("fetching wordle image", toError(error));
        return null;
    }
}

export type WordleDayResult = {
    discordId: string;
    displayName: string | null;
    guesses: number;
    gameOver: boolean;
    won: boolean;
};

// The Wordle server's records for one UTC day (YYYY-MM-DD), the same data the results image is drawn from.
// Null when the server can't be reached, so callers can tell "nobody played" apart from "couldn't check"
export async function fetchResults(date: string): Promise<WordleDayResult[] | null> {
    try {
        const token = env.WORDLE_IMAGE_TOKEN ?? env.WORDLE_WS_TOKEN;
        const res = await fetch(`${WORDLE_IMAGE_BASE}/api/results?${new URLSearchParams({date})}`, {headers: {Authorization: `Bearer ${token}`}});
        if (!res.ok) throw new Error(`Wordle results -> ${res.status}`);

        const body = await res.json() as {players: WordleDayResult[]};
        return body.players;
    } catch (error) {
        await logs.logError("fetching wordle results", toError(error));
        return null;
    }
}

// guildId makes stored per-server avatars render on the results board too
export function fetchResultsImage(guildId: string, date?: string, name = "wordle-results.png") {
    const query = new URLSearchParams({guildId});
    if (date) query.set("date", date);

    return fetchImage("/api/results-image", query, name);
}

export type PlayerAvatarFallback = {
    guildId: string;
    displayName?: string;
    avatarHash?: string | null; // Global avatar hash
    guildAvatarHash?: string | null; // Per-server avatar hash, preferred by the renderer over avatarHash
};

// The Wordle server has no bot token, so it only knows a player's avatar from today's game record -
// these fallbacks are what it renders ("?" otherwise) before the player has a record for today
export function fetchPlayerImage(discordId: string, fallback: PlayerAvatarFallback, name = "wordle-player.png") {
    const query = new URLSearchParams({discordId, guildId: fallback.guildId});
    if (fallback.displayName) query.set("displayName", fallback.displayName);
    if (fallback.avatarHash) query.set("avatarHash", fallback.avatarHash);
    if (fallback.guildAvatarHash) query.set("guildAvatarHash", fallback.guildAvatarHash);

    return fetchImage("/api/player-image", query, name);
}

export type WordleStats = {
    solves: Record<number, number>;
    lastScore: number; // NaN when unknown, 0 for a loss
    totalGames: number;
    participation: string;
    streak: number;
    longestStreak: number;
    average: string;
    recentAverage?: string;
    rank?: number;
    rankMinGames: number;
};

// The Wordle server only draws these, the stats themselves are kept here
export function fetchStatsImage(discordId: string, stats: WordleStats, player: PlayerAvatarFallback, name = "wordle-stats.png") {
    const query = new URLSearchParams({
        discordId,
        guildId: player.guildId,
        solves: [1, 2, 3, 4, 5, 6].map(guesses => stats.solves[guesses] ?? 0).join(","),
        games: String(stats.totalGames),
        participation: stats.participation,
        streak: String(stats.streak),
        longestStreak: String(stats.longestStreak),
        rankMinGames: String(stats.rankMinGames),
    });
    if (stats.lastScore >= 1) query.set("lastScore", String(stats.lastScore));
    if (Number(stats.average) > 0) query.set("average", stats.average);
    if (stats.recentAverage) query.set("recentAverage", stats.recentAverage);
    if (stats.rank) query.set("rank", String(stats.rank));
    if (player.displayName) query.set("displayName", player.displayName);
    if (player.avatarHash) query.set("avatarHash", player.avatarHash);
    if (player.guildAvatarHash) query.set("guildAvatarHash", player.guildAvatarHash);

    return fetchImage("/api/stats-image", query, name);
}
