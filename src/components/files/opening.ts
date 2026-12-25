import type { SetStateAction } from "react";
import { type Card, createEmptyCard, fsrs, type Grade, generatorParameters } from "ts-fsrs";
import { z } from "zod";
import type { PracticeData } from "@/state/atoms";
import { isPrefix } from "@/utils/misc";
import { type RepertoireIndex, repertoirePositionKey } from "@/utils/repertoireIndex";

const params = generatorParameters({ enable_fuzz: true });

const f = fsrs(params);

export const positionSchema = z.object({
    fen: z.string(),
    answer: z.string(),
    card: z.object({}).passthrough(),
});

export type Position = {
    fen: string;
    answer: string;
    card: Card;
};

export const practiceKey = (position: string, answer: string) => `${position}:${answer}`;

function storedPracticeKey({ fen, answer }: Pick<Position, "fen" | "answer">) {
    const position = repertoirePositionKey(fen);
    return position ? practiceKey(position, answer) : undefined;
}

export function findPracticePositions(
    repertoire: RepertoireIndex,
    color: "white" | "black",
    start: number[],
) {
    const prompts = new Map<string, { fen: string; answer: string; path: number[] }>();
    for (const { key, fen, answer, path } of repertoire.responses) {
        if (isPrefix(path, start) || repertoire.positions.get(key)?.turn !== color) continue;
        const id = practiceKey(key, answer);
        if (!prompts.has(id)) prompts.set(id, { fen, answer, path });
    }
    return prompts;
}

type PracticePositions = ReturnType<typeof findPracticePositions>;

export function practicePath(prompts: PracticePositions, fen: string, answer: string) {
    const key = storedPracticeKey({ fen, answer });
    return key ? prompts.get(key)?.path : undefined;
}

export function indexPracticeCards(positions: Position[]) {
    const indices = new Map<string, number>();
    for (const [index, card] of positions.entries()) {
        const key = storedPracticeKey(card);
        if (key && !indices.has(key)) indices.set(key, index);
    }
    return indices;
}

type Stats = {
    unseen: number;
    due: number;
    practiced: number;
    nextDue: Date | null;
    total: number;
};

export function getStats(positions: Position[]) {
    const stats: Stats = {
        unseen: 0,
        due: 0,
        practiced: 0,
        nextDue: null,
        total: positions.length,
    };
    const now = new Date();
    for (const card of positions) {
        const dueDate = new Date(card.card.due);
        if (card.card.reps === 0) {
            stats.unseen++;
        } else if (dueDate <= now) {
            stats.due++;
        } else {
            stats.practiced++;
            if (!stats.nextDue || dueDate < stats.nextDue) {
                stats.nextDue = dueDate;
            }
        }
    }
    return stats;
}

export function getCardForReview(
    positions: Position[],
    options: { random: boolean } = { random: false },
): Position | null {
    if (options.random) {
        return positions[Math.floor(Math.random() * positions.length)];
    }
    const now = new Date();

    const filtered = positions.filter((position) => new Date(position.card.due) <= now);

    return filtered.length > 0 ? filtered[0] : null;
}

export function updateCardPerformance(
    setPositions: React.Dispatch<SetStateAction<PracticeData>>,
    i: number,
    card: Card,
    grade: 1 | 2 | 3 | 4,
) {
    const schedulingCards = f.repeat(card, new Date());

    const { card: newCard, log } = schedulingCards[grade];

    setPositions((data) => {
        const position = data.positions[i];
        position.card = newCard;
        data.logs.push({ ...log, fen: position.fen, answer: position.answer });
        return {
            ...data,
        };
    });
}

function isNewerReview(candidate: Position, previous: Position) {
    const candidateTime = +new Date(candidate.card.last_review ?? 0) || 0;
    const previousTime = +new Date(previous.card.last_review ?? 0) || 0;
    return (
        candidateTime > previousTime ||
        (candidateTime === previousTime && candidate.card.reps > previous.card.reps)
    );
}

function latestCards(cards: Position[]) {
    const byKey = new Map<string, Position>();
    for (const card of cards) {
        const key = storedPracticeKey(card);
        if (!key) continue;
        const previous = byKey.get(key);
        if (!previous || isNewerReview(card, previous)) {
            byKey.set(key, card);
        }
    }
    return byKey;
}

export function syncDeck(existing: PracticeData, prompts: PracticePositions) {
    const archive = existing.archivedPositions ?? [];
    const activeCards = latestCards(existing.positions);
    const archivedCards = latestCards(archive);
    const selected = new Set<Position>();
    const positions: Position[] = [];
    let added = 0;
    let removed = existing.positions.length;

    for (const [key, { fen, answer }] of prompts) {
        const active = activeCards.get(key);
        const archived = archivedCards.get(key);
        const previous =
            archived && (!active || isNewerReview(archived, active)) ? archived : active;
        if (active) removed--;
        else added++;
        if (previous) selected.add(previous);
        positions.push(
            previous?.fen === fen
                ? previous
                : { fen, answer, card: previous?.card ?? createEmptyCard() },
        );
    }

    // A duplicate or deleted line can still have a distinct reviewed FSRS state worth retaining.
    // Keep legacy logs verbatim and use the latest reviewed schedule across both copies.
    // A legacy version may recreate a card without its archived history.
    const archivedPositions = [...archive, ...existing.positions].filter(
        (entry) => !selected.has(entry) && (entry.card.reps > 0 || entry.card.last_review != null),
    );
    if (
        positions.length === existing.positions.length &&
        positions.every((entry, index) => entry === existing.positions[index]) &&
        archivedPositions.length === archive.length &&
        archivedPositions.every((entry, index) => entry === archive[index])
    ) {
        return { deck: existing, added, removed };
    }
    return { deck: { ...existing, positions, archivedPositions }, added, removed };
}

export function getNextReviewTimes(card: Card): Record<Grade, Date> {
    const schedulingCards = f.repeat(card, new Date());
    return {
        1: schedulingCards[1].card.due,
        2: schedulingCards[2].card.due,
        3: schedulingCards[3].card.due,
        4: schedulingCards[4].card.due,
    };
}

export function formatReviewInterval(dueDate: Date): string {
    const now = new Date();
    const diffMs = dueDate.getTime() - now.getTime();
    const diffMin = Math.round(diffMs / 60000);
    const diffHrs = Math.round(diffMs / 3600000);
    const diffDays = Math.round(diffMs / 86400000);

    if (diffMin < 1) return "< 1m";
    if (diffMin < 60) return `${diffMin}m`;
    if (diffHrs < 24) return `${diffHrs}h`;
    if (diffDays < 30) return `${diffDays}d`;
    return `${Math.round(diffDays / 30)}mo`;
}
