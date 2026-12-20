import {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonInteraction,
    ButtonStyle,
    ChatInputCommandInteraction,
    InteractionResponseType,
    InteractionEditReplyOptions,
    MessageFlags,
    Routes,
    SlashCommandBuilder
} from "discord.js";
import {getFieldForAllUsers, getUserField, removeUserField, setUserField, userFields} from "#src/modules/localStorage.mts";
import {embedMessage} from "#src/formatting/styledEmbed.mts";
import colors from "#src/consts/colors.mts";
import {daysSince, discordTimeOfDay} from "#src/core/util.mts";
import {channels, guildID} from "#src/core/phantys_home.mts";
import {getGuild} from "#src/core/discord.mts";
import {fetchStatsImage} from "#src/modules/wordleImages.mts";
import wordlePlayStatus from "#src/modules/wordlePlayStatus.mts";

// Discord doesn't support custom button colors - Secondary (gray) is the closest to "dark"
// statsUserId is whose stats the button shows, for messages about one specific player
export function playButtonRow(statsUserId?: string) {
    return new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
            .setCustomId("commands.wordle#play")
            .setLabel("Play!")
            .setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
            .setCustomId(statsUserId ? `commands.wordle#stats:${statsUserId}` : "commands.wordle#stats")
            .setLabel("View stats")
            .setStyle(ButtonStyle.Secondary)
    );
}

export const name = 'wordle';

export function init() {
    return new SlashCommandBuilder()
        .setName("wordle")
        .setDescription("Do wordle-related things")
        .addSubcommand(subcommand => subcommand
            .setName('play')
            .setDescription("Launch today's Wordle")
        )
        .addSubcommand(subcommand => subcommand
            .setName('stats')
            .setDescription("View your tracked wordle stats")
            .addUserOption(option =>
                option.setName("user")
                    .setDescription("User to view the wordle stats of (optional)")
            )
        )
        .addSubcommand(subcommand => subcommand
            .setName('reminder')
            .setDescription("Get pinged daily at 10 AM to play that day's Wordle")
            .addStringOption(option =>
                option.setName("state")
                    .setDescription("Turn daily reminders on or off")
                    .setRequired(true)
                    .addChoices(
                        {name: "on", value: "on"},
                        {name: "off", value: "off"},
                    )
            )
        );
}

export type wordleKeys = keyof typeof userFields.Wordle;

const RECENT_SOLVES = 30;

export function getWordleStats(userID: string) {
    const solves: Record<number, number> = {
        1: getUserField(userID, userFields.Wordle.Solves1) ?? 0,
        2: getUserField(userID, userFields.Wordle.Solves2) ?? 0,
        3: getUserField(userID, userFields.Wordle.Solves3) ?? 0,
        4: getUserField(userID, userFields.Wordle.Solves4) ?? 0,
        5: getUserField(userID, userFields.Wordle.Solves5) ?? 0,
        6: getUserField(userID, userFields.Wordle.Solves6) ?? 0,
        0: getUserField(userID, userFields.Wordle.SolvesX) ?? 0,
    };

    const streak = getUserField(userID, userFields.Wordle.Streak) ?? 0;
    const longestStreak = Math.max(Number(getUserField(userID, userFields.Wordle.LongestStreak) ?? 0), Number(streak));
    const lastScore = getUserField(userID, userFields.Wordle.LastScore) ?? NaN;
    const firstPlayed = getUserField(userID, userFields.Wordle.FirstPlayed);

    const totalGames = Object.values(solves).reduce((acc, val) => acc + Number(val), 0);
    const successfulGames = totalGames - solves[0];
    const weightedSum = Object.entries(solves)
        .filter(([score]) => score !== "0")
        .reduce((acc, [score, count]) => acc + (Number(score) * Number(count)), 0);

    const average = successfulGames > 0 ? (weightedSum / successfulGames).toFixed(2) : "0";
    const daysTracked = firstPlayed ? daysSince(firstPlayed) : 0;
    const participation = daysTracked > 0 ? ((totalGames / daysTracked) * 100).toFixed(1) : "0";

    // Average over the most recent solves only (losses excluded, like the all-time average). Tracked since 3.14.0,
    // so players start with fewer than RECENT_SOLVES and the count is shown alongside
    const scores: number[] = getUserField(userID, userFields.Wordle.Scores) ?? [];
    const recentSolves = scores.filter(score => score > 0).slice(-RECENT_SOLVES);
    const recentAverage = recentSolves.length > 0
        ? (recentSolves.reduce((acc, score) => acc + score, 0) / recentSolves.length).toFixed(2)
        : undefined;

    return {solves, streak, longestStreak, lastScore, firstPlayed, totalGames, average, participation, recentAverage, recentCount: recentSolves.length};
}

const RANK_MIN_GAMES = 15; // Without a minimum, a single lucky game would be unbeatable

// Place by all-time average (lower is better) among current members with enough games. Equal averages share a place,
// undefined for anyone who isn't ranked
export function getServerRank(userID: string): number | undefined {
    const members = getGuild().members.cache;
    const averages = new Map<string, number>();

    for (const {user} of getFieldForAllUsers(userFields.Wordle.LastPlayed)) {
        if (!members.has(user)) continue;
        const {totalGames, average} = getWordleStats(user);
        if (totalGames >= RANK_MIN_GAMES && Number(average) > 0) averages.set(user, Number(average));
    }

    const own = averages.get(userID);
    if (own === undefined) return undefined;
    return 1 + [...averages.values()].filter(average => average < own).length;
}

const STATS_IMAGE_NAME = "wordle-stats.png";

// The stats as an image, or as text when the Wordle server can't render one
async function buildStatsMessage(userID: string, pronouns: readonly [unknown, string, string]): Promise<InteractionEditReplyOptions> {
    const stats = getWordleStats(userID);
    const rank = getServerRank(userID);
    const member = getGuild().members.cache.get(userID);

    const image = await fetchStatsImage(userID, {...stats, rank, rankMinGames: RANK_MIN_GAMES}, {
        guildId: guildID,
        displayName: member?.displayName,
        avatarHash: member?.user.avatar,
        guildAvatarHash: member?.avatar,
    }, STATS_IMAGE_NAME);

    return {
        files: image ? [image] : [],
        ...embedMessage<InteractionEditReplyOptions>({
            body: image ? "-# This information may not be entirely accurate." : buildStatsBody(userID, pronouns, rank),
            footer: "wordle stats",
            title: "Wordle game stats",
            color: colors.Primary,
            image: image ? `attachment://${STATS_IMAGE_NAME}` : null,
        }),
    };
}

function buildStatsBody(userID: string, pronouns: readonly [unknown, string, string], rank?: number) {
    const {solves, streak, longestStreak, lastScore, totalGames, average, participation, recentAverage, recentCount} = getWordleStats(userID);

    return `${pronouns[0]} played **${totalGames} games** (**${participation}% participation**), with a streak of **${streak} days** (longest: **${longestStreak} days**).`
        + `\n### ${pronouns[1]} average score is **${average}**.`
        + (recentAverage ? `\n${recentCount === 1 ? `${pronouns[1]} last solve` : `${pronouns[1]} last ${recentCount} solves`} average **${recentAverage}**.` : "")
        + (rank ? `\n${pronouns[1]} server rank is **#${rank}**.` : totalGames < RANK_MIN_GAMES ? `\n${RANK_MIN_GAMES} games minimum to get ranking.` : "")
        + `\nBelow is ${pronouns[2]} solve graph.`
        + '\n' + renderBarGraph(solves, lastScore)
        + `\n-# This information may not be entirely accurate.`;
}

// Normal commands don't get a reply() helper for this - Discord's client opens the
// Activity itself once it sees this response type, no message needs sending.
async function launchActivity(interaction: ChatInputCommandInteraction | ButtonInteraction) {
    await interaction.client.rest.post(
        Routes.interactionCallback(interaction.id, interaction.token),
        {body: {type: InteractionResponseType.LaunchActivity}, auth: false}
    );

    void wordlePlayStatus.announceStarted(interaction.user.id);
}

export async function buttonPressed(buttonID: string, interaction: ButtonInteraction) {
    if (buttonID === "play") await launchActivity(interaction);

    // Buttons posted before 3.14.2 carry no target id, those still show the clicker their own stats
    const [action, targetID] = buttonID.split(":");

    if (action === "stats") {
        const isSelf = !targetID || targetID === interaction.user.id;
        const userID = isSelf ? interaction.user.id : targetID;
        const pronouns = isSelf
            ? ["You", "Your", "your"] as const
            : [`<@${targetID}>`, "Their", "their"] as const;

        await interaction.deferReply({flags: MessageFlags.Ephemeral}); // Rendering can take longer than the 3s Discord allows
        await interaction.editReply(await buildStatsMessage(userID, pronouns));
    }
}

export async function react(interaction: ChatInputCommandInteraction) {
    switch (interaction.options.getSubcommand()) {

        case "play": {
            if (interaction.channelId !== channels.Arcade) {
                await interaction.reply({
                    content: `Please play in <#${channels.Arcade}> instead!`,
                    flags: MessageFlags.Ephemeral,
                });
                break;
            }

            await launchActivity(interaction);
        } break;

        case "stats": {
            const user = interaction.options.getUser('user');
            const userID = user?.id ?? interaction.user.id;
            const pronouns = user ? [user, "Their", "their"] as const : ["You", "Your", "your"] as const;

            await interaction.deferReply();
            await interaction.editReply(await buildStatsMessage(userID, pronouns));
        } break;

        case "reminder": {
            const state = interaction.options.getString("state", true);

            if (state === "on") {
                await setUserField(interaction.user.id, userFields.Wordle.ReminderEnabled);
            } else {
                await removeUserField(interaction.user.id, userFields.Wordle.ReminderEnabled);
            }

            await interaction.reply(
                embedMessage({
                    body: state === "on"
                        ? `You'll now be pinged daily at **${discordTimeOfDay(10, 0, "Europe/Amsterdam")}** to play that day's Wordle.` // Matches the daily cron in eventInit.mts
                        : "You won't be pinged for Wordle reminders anymore.",
                    color: colors.Primary,
                    ephemeral: true,
                })
            );
        } break;
    }
}

const FULL_BLOCK = "█";
const WIDTH = 18;

export function renderBarGraph( solves_x: Record<number, number>, lastScore: number ): string {
    const values = Object.values(solves_x);
    const max = Math.max(...values);

    let output = "```ansi\n";

    for (let x = 1; x <= 6; x++) {
        const value = solves_x[x] ?? 0;
        const barLength = max === 0
            ? 0
            : Math.round((value / max) * WIDTH);

        output += x === lastScore ? `${x}: \x1b[0;32m${FULL_BLOCK.repeat(barLength)}\x1b[0m\n` : `${x}: ${FULL_BLOCK.repeat(barLength)}\n`;
    }

    return output + "```";
}