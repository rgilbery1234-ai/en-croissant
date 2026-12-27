import { type Color, makeUci } from "chessops";
import type { RepertoireIndex } from "@/utils/repertoireIndex";
import type { TreeNode } from "@/utils/treeReducer";
import type { Deck, Line } from "./lines";

type PositionIndex = Pick<RepertoireIndex, "keysByFen" | "positions">;

// Require a shared playable suffix (including the last trainee move). Matching
// terminal positions alone tells us nothing about the decisions being practised.
export function transposedLineKey(
    nodes: readonly TreeNode[],
    start: number,
    side: Color,
    { keysByFen, positions }: PositionIndex,
) {
    const anchor = keysByFen.get(nodes[start].fen);
    if (!anchor) return undefined;
    const answers: [string, string?][] = [];
    const replies: string[] = [];
    const moves: string[] = [];
    let lastAnswer = -1;
    let continuation: string | undefined;
    for (let i = start; i < nodes.length - 1; i++) {
        const key = keysByFen.get(nodes[i].fen);
        const move = nodes[i + 1].move;
        if (!key || !move) return undefined;
        const uci = makeUci(move);
        moves.push(uci);
        const position = positions.get(key);
        if (position?.turn === side) {
            // Real choices at a position remain distinct, including different
            // responses stored in separate occurrences of that position.
            answers.push([uci, position.moves.size > 1 ? key : undefined]);
            lastAnswer = moves.length - 1;
            continuation = key;
        } else replies.push(uci);
    }
    if (lastAnswer < 0) return undefined;
    return JSON.stringify([
        start,
        anchor,
        answers,
        replies.sort(),
        continuation,
        moves.slice(lastAnswer),
    ]);
}

export function groupLineSchedules<T extends { id: string }>(
    lines: readonly T[],
    deck: Deck,
    merge: boolean,
    keyFor: (line: T) => string | undefined,
) {
    const groups = new Map<string, { line: T; alternatives: T[] }>();
    for (const line of lines) {
        const equivalent = merge ? keyFor(line) : undefined;
        const key = equivalent ? `transposed:${equivalent}` : line.id;
        const group = groups.get(key);
        if (!group) {
            groups.set(key, { line, alternatives: [] });
            continue;
        }
        const active = deck.get(group.line.id)?.card;
        const candidate = deck.get(line.id)?.card;
        const newer =
            candidate &&
            (!active ||
                +(candidate.last_review ?? 0) > +(active.last_review ?? 0) ||
                (+(candidate.last_review ?? 0) === +(active.last_review ?? 0) &&
                    candidate.reps > active.reps));
        if (newer) {
            group.alternatives.push(group.line);
            group.line = line;
        } else {
            group.alternatives.push(line);
        }
    }
    // Alternatives stay archived in the original schedule store. Neither
    // switching modes nor grouping overwrites their schedules or review logs.
    return [...groups.values()];
}

export function sharedSchedules(
    repertoire: Line[],
    pool: Line[],
    deck: Deck | undefined,
    merge: boolean,
) {
    if (!merge || !deck || repertoire === pool) return new Map<string, string>();
    const ids = new Map<string, string>();
    const candidates = [
        ...new Map([...repertoire, ...pool].map((line) => [line.id, line])).values(),
    ];
    for (const { line, alternatives } of groupLineSchedules(
        candidates,
        deck,
        true,
        (line) => line.transpositionKey,
    )) {
        if (!deck.has(line.id)) continue;
        for (const alternative of alternatives) ids.set(alternative.id, line.id);
    }
    return ids;
}
