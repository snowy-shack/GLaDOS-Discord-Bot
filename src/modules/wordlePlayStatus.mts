import {ActionRowBuilder, AttachmentBuilder, ButtonBuilder, EmbedBuilder, GuildMember, Message} from "discord.js";
import * as logs from "#src/core/logs.mts";
import {toError} from "#src/core/try-catch.mts";
import {getChannel, getMember} from "#src/core/discord.mts";
import {channels, guildID} from "#src/core/phantys_home.mts";
import {embedMessage} from "#src/formatting/styledEmbed.mts";
import colors from "#src/consts/colors.mts";
import {fetchPlayerImage, fetchResults} from "#src/modules/wordleImages.mts";
import {playButtonRow} from "#src/commands/wordle.mts";
import {getGlobalField, getUserField, globalFields, setGlobalField, userFields} from "#src/modules/localStorage.mts";

const PLAYER_IMAGE_NAME = "wordle-player.png";

// One play status message per player per day. Entries stay until the midnight clear, so a player gets
// at most one "is playing" post a day, edited into "was playing" exactly once. Also stored (by message id),
// so after a restart the same messages are picked back up instead of being forgotten and posted again.
type PlayStatusEntry = { messageId: Promise<string | null>; finished: boolean };
const activeGames = new Map<string, PlayStatusEntry>();

// Only ever holds one Wordle day, the first message of a new day replaces the previous one
type StoredPlayStatus = { day: string; players: Record<string, { messageId: string; finished: boolean }> };

// YYYY-MM-DD, flips at midnight UTC like the Wordle server's records. The LastPlayed field can't tell which Wordle
// someone played around midnight, that one is saved in Amsterdam time
function wordleDay(): string {
    return new Date().toISOString().slice(0, 10);
}

function getStored(): StoredPlayStatus | undefined {
    return getGlobalField(globalFields.Wordle.PlayStatus);
}

function storeEntry(discordId: string, day: string, messageId: string, finished: boolean) {
    const stored = getStored();
    if (stored && stored.day > day) return; // Sent right around midnight, don't overwrite the new day with the old one

    const players = {...(stored?.day === day ? stored.players : {}), [discordId]: {messageId, finished}};
    // A failed save is already logged, and shouldn't get in the way of the message itself
    void setGlobalField(globalFields.Wordle.PlayStatus, {day, players} satisfies StoredPlayStatus).catch(() => undefined);
}

function getEntry(discordId: string): PlayStatusEntry | undefined {
    const active = activeGames.get(discordId);
    if (active) return active;

    // Not in memory, but it might be from before a restart
    const stored = getStored();
    const player = stored?.day === wordleDay() ? stored.players[discordId] : undefined;
    if (!player) return undefined;

    const entry = {messageId: Promise.resolve(player.messageId), finished: player.finished};
    activeGames.set(discordId, entry);
    return entry;
}

// Per-player edit chain: a slow per-move edit can never land after (and overwrite) the "was playing" edit
const editChains = new Map<string, Promise<void>>();
// Players with a per-move edit already waiting in their chain - it renders the latest board anyway, so more moves just ride along
const progressQueued = new Set<string>();

function enqueueEdit(discordId: string, job: () => Promise<void>): Promise<void> {
    const run = (editChains.get(discordId) ?? Promise.resolve()).then(job).catch(async (error: unknown) => {
        await logs.logError("editing wordle play status", toError(error));
    });
    editChains.set(discordId, run);
    return run;
}

// No `flags` field, unlike MessageCreateOptions/MessageEditOptions - so this satisfies both .send() and .edit()
type PlayStatusPayload = {
    content: string;
    components: ActionRowBuilder<ButtonBuilder>[];
    files: AttachmentBuilder[];
    embeds: EmbedBuilder[];
};

// The Wordle server has no bot token, so without these it only knows an avatar once the player has a record for today
function imageFor(discordId: string, member: GuildMember | undefined) {
    return fetchPlayerImage(discordId, {
        guildId: guildID,
        displayName: member?.displayName,
        avatarHash: member?.user.avatar,
        guildAvatarHash: member?.avatar,
    }, PLAYER_IMAGE_NAME);
}

function buildPayload(discordId: string, member: GuildMember | undefined, verb: "is" | "was", image: AttachmentBuilder | null): PlayStatusPayload {
    const streak = getUserField(discordId, userFields.Wordle.Streak) ?? 0;
    let body = `## <@${discordId}> ${verb} playing\nCurrent streak: \`${streak} 🔥\``;

    if (verb === "was") {
        const lastScore = getUserField(discordId, userFields.Wordle.LastScore) ?? 0;
        body += lastScore >= 1 ? `\nSolved in: \`${lastScore}/6\`` : `\nFailed. Streak broken`;
    }

    return {
        content: "",
        components: [playButtonRow(discordId)],
        files: image ? [image] : [],
        ...embedMessage<{embeds: EmbedBuilder[]}>({
            body,
            color: colors.Primary,
            thumbnail: member?.displayAvatarURL() ?? null,
            image: image ? `attachment://${PLAYER_IMAGE_NAME}` : null,
        }),
    };
}

async function sendToArcade(payload: PlayStatusPayload): Promise<Message | null> {
    const channel = await getChannel(channels.Arcade);
    if (!channel || !("send" in channel)) return null;
    return channel.send(payload);
}

// By id, because there's no Message object left for something that was sent before a restart
async function editInArcade(messageId: string, payload: PlayStatusPayload): Promise<void> {
    const channel = await getChannel(channels.Arcade);
    if (!channel || !("messages" in channel)) return;
    await channel.messages.edit(messageId, {...payload, attachments: []});
}

// The Wordle server knows about every game, including ones that finished while GLaDOS was offline.
// If it can't be reached, assume the game is still going
async function hasFinished(discordId: string, day: string): Promise<boolean> {
    const results = await fetchResults(day);
    return results?.some(result => result.discordId === discordId && result.gameOver) ?? false;
}

// A fresh game almost certainly has no record yet, so this image usually comes back the fallback-avatar empty board
function announceStarted(discordId: string) {
    if (getEntry(discordId)) return;
    const day = wordleDay();

    // Registered synchronously so a second /wordle play while this one is still sending can't post a duplicate
    const messageId = (async () => {
        if (await hasFinished(discordId, day)) return null; // Just reopening the finished board

        const member = await getMember(discordId);
        const image = await imageFor(discordId, member);
        const message = await sendToArcade(buildPayload(discordId, member, "is", image));
        if (!message) return null;

        storeEntry(discordId, day, message.id, false);
        return message.id;
    })().catch(async (error: unknown) => {
        await logs.logError("announcing wordle game started", toError(error));
        return null;
    });

    activeGames.set(discordId, {messageId, finished: false});
}

// After every completed row: refreshes the board image on today's "is playing" message. Only ever edits -
// a game started without /wordle play has no message, and finishing posts one anyway
function announceProgress(discordId: string) {
    const entry = getEntry(discordId);
    if (!entry || entry.finished || progressQueued.has(discordId)) return;

    progressQueued.add(discordId);
    return enqueueEdit(discordId, async () => {
        progressQueued.delete(discordId);
        const current = activeGames.get(discordId);
        if (!current || current.finished) return;

        const messageId = await current.messageId;
        if (!messageId) return;

        const member = await getMember(discordId);
        const image = await imageFor(discordId, member);
        // A failed render keeps the previous image rather than stripping it; finishing while rendering skips straight to "was playing"
        if (!image || activeGames.get(discordId)?.finished) return;

        await editInArcade(messageId, buildPayload(discordId, member, "is", image));
    });
}

async function announceFinished(discordId: string) {
    const entry = getEntry(discordId);
    if (entry?.finished) return;

    const day = wordleDay();
    const messageId = entry?.messageId ?? Promise.resolve(null);
    // Kept in the map (not deleted) so neither a new "is playing" nor another "was playing" goes out today
    activeGames.set(discordId, {messageId, finished: true});

    await enqueueEdit(discordId, async () => {
        const member = await getMember(discordId);
        const image = await imageFor(discordId, member);
        const payload = buildPayload(discordId, member, "was", image);

        const existingId = await messageId;
        if (existingId) await editInArcade(existingId, payload);

        const finalId = existingId ?? (await sendToArcade(payload))?.id;
        if (finalId) storeEntry(discordId, day, finalId, true);
    });
}

// Reset at the Wordle day boundary, so each player can get a new play status message for the new day
function clearActiveGames() {
    activeGames.clear();
    editChains.clear();
    progressQueued.clear();
}

export default {announceStarted, announceProgress, announceFinished, clearActiveGames};
