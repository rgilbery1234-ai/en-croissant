import type { Color } from "chessops";
import { makeFen } from "chessops/fen";
import { parseSan } from "chessops/san";
import type { Card } from "ts-fsrs";
import type { Position } from "@/components/files/opening";
import { stripClock, uciNormalize } from "./chess";
import { positionFromFen } from "./chessops";
import {
    exactNodeAtPath,
    isRepertoireTurn,
    primaryMoveIndex,
    repertoireMoveRole,
    savedMoveAtPath,
} from "./repertoireMoveRoles";
import type { ListNode, TreeNode } from "./treeReducer";

export const moveTrainingModes = ["off", "primary", "any", "all", "smart"] as const;
export type MoveTrainingMode = (typeof moveTrainingModes)[number];
export type MoveTrainingScope = Exclude<MoveTrainingMode, "off"> | "single";

export type TrainingMove = {
    id: string;
    position: string;
    fen: string;
    uci: string;
    san: string;
    role: "primary" | "alternative";
    parentPath: number[];
    childIndex: number;
};

export type TrainingRequest = {
    file: string;
    game: number;
    path: number[];
};

export type TrainingPrompt = {
    file: string;
    game: number;
    target: TrainingMove;
    startedAt: number;
    attempt?: {
        uci: string;
        timeTaken: number;
    };
};

function cardId(position: string, uci: string) {
    return `${position}:${uci}`;
}

function choicesAt(parent: TreeNode, parentPath: number[]): TrainingMove[] {
    const [position] = positionFromFen(parent.fen);
    if (!position) return [];
    const key = stripClock(makeFen(position.toSetup()));
    const primary = primaryMoveIndex(parent);
    return parent.children.flatMap((child, childIndex) => {
        const role = repertoireMoveRole(child, childIndex, primary);
        if (!child.move || !child.san || role === "study") return [];
        const uci = uciNormalize(position, child.move);
        return [
            {
                id: cardId(key, uci),
                position: key,
                fen: parent.fen,
                uci,
                san: child.san,
                role,
                parentPath,
                childIndex,
            },
        ];
    });
}

export function buildMoveTrainingCatalog(root: TreeNode, color: Color, start: number[]) {
    const startNode = exactNodeAtPath(root, start);
    const stack: ListNode[] = [{ node: startNode ?? root, position: startNode ? start : [] }];
    const unique = new Map<string, TrainingMove>();
    const byPosition = new Map<string, TrainingMove[]>();
    const byPath = new Map<string, TrainingMove[]>();

    while (stack.length) {
        const { node, position } = stack.pop()!;
        if (node.children.length === 0) continue;
        if (isRepertoireTurn(node, color)) {
            const choices = choicesAt(node, position);
            if (!choices.length) continue;
            byPath.set(position.join(","), choices);
            const occurrences = byPosition.get(choices[0].position) ?? [];
            for (const choice of choices) {
                occurrences.push(choice);
                const existing = unique.get(choice.id);
                if (!existing || (existing.role === "alternative" && choice.role === "primary")) {
                    unique.set(choice.id, choice);
                }
            }
            byPosition.set(choices[0].position, occurrences);
            for (const choice of choices.toReversed()) {
                stack.push({
                    node: node.children[choice.childIndex],
                    position: [...position, choice.childIndex],
                });
            }
        } else {
            for (let index = node.children.length - 1; index >= 0; index--) {
                stack.push({ node: node.children[index], position: [...position, index] });
            }
        }
    }
    return { moves: [...unique.values()], byPosition, byPath };
}

export type MoveTrainingCatalog = ReturnType<typeof buildMoveTrainingCatalog>;

export function requestedAlternative(root: TreeNode, color: Color, path: number[]) {
    const saved = savedMoveAtPath(root, path);
    if (!saved || !isRepertoireTurn(saved.parent, color)) return;
    const move = choicesAt(saved.parent, path.slice(0, -1)).find(
        (choice) => choice.childIndex === saved.index && choice.role === "alternative",
    );
    return move;
}

export function migrateLegacyCards(positions: Position[]) {
    const cards = new Map<string, Card>();
    for (const { fen, answer, card } of positions) {
        const [position] = positionFromFen(fen);
        const move = position && parseSan(position, answer);
        if (!position || !move) continue;
        const key = cardId(stripClock(makeFen(position.toSetup())), uciNormalize(position, move));
        const previous = cards.get(key);
        if (!previous || +new Date(card.last_review ?? 0) > +new Date(previous.last_review ?? 0)) {
            cards.set(key, card);
        }
    }
    return cards;
}

export function reviewQueue(
    moves: TrainingMove[],
    mode: Exclude<MoveTrainingScope, "single">,
    cardFor: (move: TrainingMove) => Card,
    now = new Date(),
) {
    if (mode === "all") return moves;
    const due = moves.filter(
        (move) =>
            (mode !== "primary" || move.role === "primary") && new Date(cardFor(move).due) <= now,
    );
    if (mode === "any") {
        const seen = new Set<string>();
        return due.filter(({ position }) => {
            if (seen.has(position)) return false;
            seen.add(position);
            return true;
        });
    }
    if (mode !== "smart") return due;
    return due.sort((a, b) => {
        const first = cardFor(a);
        const second = cardFor(b);
        return (
            second.difficulty - first.difficulty ||
            Number(b.role === "alternative") - Number(a.role === "alternative") ||
            +new Date(first.due) - +new Date(second.due)
        );
    });
}

export function playedTrainingMove(
    parent: TreeNode,
    catalog: MoveTrainingCatalog,
    target: TrainingMove,
    uci: string,
    remaining: TrainingMove[],
    scope: MoveTrainingScope,
) {
    const local =
        catalog.byPath.get(target.parentPath.join(",")) ?? choicesAt(parent, target.parentPath);
    const played =
        (target.uci === uci ? target : undefined) ?? local.find((move) => move.uci === uci);
    const transposed =
        played ?? catalog.byPosition.get(target.position)?.find((move) => move.uci === uci);
    if (
        transposed &&
        !played &&
        parent.children.some(
            (child) => child.trainingRole === "study" && child.san === transposed.san,
        )
    )
        return { kind: "incorrect" } as const;
    if (!transposed) return { kind: "incorrect" } as const;
    const accepted =
        scope === "any" ||
        target.id === transposed.id ||
        ((scope === "all" || scope === "smart") &&
            remaining.some((move) => move.id === transposed.id));
    return { kind: accepted ? "correct" : "other", move: transposed } as const;
}

export function nextSavedContinuation(
    root: TreeNode,
    catalog: MoveTrainingCatalog,
    played: TrainingMove,
    remaining: TrainingMove[],
) {
    const path = [...played.parentPath, played.childIndex];
    const node = exactNodeAtPath(root, path);
    const pending = new Set(remaining.map((move) => move.id));
    for (const [index] of (node?.children ?? []).entries()) {
        const next = catalog.byPath
            .get([...path, index].join(","))
            ?.find((move) => pending.has(move.id));
        if (next) return next;
    }
}
