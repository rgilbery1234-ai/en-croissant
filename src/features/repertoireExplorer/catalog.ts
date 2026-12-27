import { makeUci } from "chessops";
import { INITIAL_FEN } from "chessops/fen";
import { memoize } from "proxy-memoize";
import {
    collectLines,
    isTrainingEndpoint,
    lineCatalog,
    lineId,
    sideToMove,
} from "@/features/lineTraining/lines";
import { transposedLineKey } from "@/features/lineTraining/transpositions";
import { ANNOTATION_INFO } from "@/utils/annotation";
import { indexRepertoire } from "@/utils/repertoireIndex";
import type { GameHeaders, TreeNode } from "@/utils/treeReducer";

export type Opening = { name: string; eco: string };
export type Entry = {
    id: string;
    path: number[];
    parent?: Entry;
    children: Entry[];
    name: string;
    eco?: string;
    opening?: Opening;
    note: string;
    positionKey?: string;
    start: number;
    end: number;
    lineId?: string;
    transpositionKey?: string;
    manual: boolean;
    lastAlternate: number;
    search: string;
    moves: string;
    notation: string;
};

export type Chapter = ReturnType<typeof indexChapter>;
export const normalize = (text: string) =>
    text
        .normalize("NFKD")
        .replace(/\p{M}/gu, "")
        .toLowerCase()
        .replace(/\bdefence\b/g, "defense");
export const normalizeMoves = (text: string) =>
    normalize(text)
        .replace(/\d+\s*\.+/g, " ")
        .replace(/0-0(-0)?/g, (m) => m.replace(/0/g, "o"))
        .replace(/[!?+#]/g, "")
        .trim()
        .replace(/\s+/g, " ");
const initialPosition = INITIAL_FEN.split(" ").slice(0, 4).join(" ");

export function readOpenings(sources: string[]) {
    const openings = new Map<string, Opening>();
    for (const source of sources) {
        for (const row of source.split(/\r?\n/).slice(1)) {
            const [eco, name, moves] = row.split("\t");
            if (moves && name) openings.set(normalizeMoves(moves), { name, eco });
        }
    }
    return openings;
}

function labelMove(parent: TreeNode, node: TreeNode) {
    const [, turn, , , , number] = parent.fen.split(" ");
    return `${number ?? "1"}${turn === "b" ? "..." : "."}${node.san}`;
}

export const indexChapter = memoize(
    ({
        root,
        headers,
        openings,
    }: {
        root: TreeNode;
        headers: GameHeaders;
        openings: ReadonlyMap<string, Opening>;
    }) => {
        const index = indexRepertoire(root);
        const side = headers.orientation ?? "white";
        const byId = new Map<string, Entry>();
        const byPath = new Map<string, Entry>();
        const byPosition = new Map<string, Entry[]>();
        const leaves: Entry[] = [];
        const annotated: Entry[] = [];
        const chapterTitle =
            [headers.event, headers.other?.Chapter, headers.other?.Title].find(
                (title) => title && title !== "?",
            ) ||
            [headers.white, headers.black].filter((name) => name && name !== "?").join(" – ") ||
            "Untitled chapter";
        const rootKey = index.keysByFen.get(root.fen);
        const rootOpening = headers.other?.Opening;
        const rootEco = headers.eco || headers.other?.ECO;
        const chapterLabel = [rootOpening, headers.other?.Variation].filter(Boolean).join(": ");
        const standard = rootKey === initialPosition;

        const trail: TreeNode[] = [];
        function walk(
            node: TreeNode,
            path: number[],
            uci: string,
            moves: string,
            notation: string,
            notes: string,
            lastAlternate: number,
            answered: boolean,
            inherited?: Opening,
            parent?: Entry,
            previous?: TreeNode,
        ): Entry {
            trail.push(node);
            const found = (standard && moves && openings.get(moves)) || undefined;
            const opening = found ?? inherited;
            const openingChanged = found && found.name !== inherited?.name;
            const positionKey = index.keysByFen.get(node.fen);
            const note = normalize(
                [
                    node.comment,
                    ...node.annotations.flatMap((annotation) => [
                        annotation,
                        "$" + ANNOTATION_INFO[annotation].nag,
                        ANNOTATION_INFO[annotation].name,
                    ]),
                ]
                    .join(" ")
                    .trim(),
            );
            const entry: Entry = {
                id: JSON.stringify([rootKey ?? root.fen, uci]),
                path,
                parent,
                children: [],
                name: previous
                    ? openingChanged
                        ? found.name
                        : labelMove(previous, node)
                    : chapterLabel || chapterTitle,
                eco: opening?.eco ?? rootEco,
                opening,
                note,
                positionKey,
                start: leaves.length,
                end: leaves.length,
                lineId:
                    answered && rootKey && isTrainingEndpoint(node)
                        ? lineId(rootKey, 0, uci)
                        : undefined,
                lastAlternate,
                manual: lastAlternate >= 0,
                search: "",
                moves,
                notation,
            };
            byId.set(entry.id, entry);
            byPath.set(path.join(","), entry);
            if (positionKey) {
                let occurrences = byPosition.get(positionKey);
                if (!occurrences) byPosition.set(positionKey, (occurrences = []));
                occurrences.push(entry);
            }
            if (note && node.children.length) annotated.push(entry);
            const nextNotes = note ? `${notes} ${note}` : notes;
            entry.search = normalize(
                [
                    chapterTitle,
                    headers.other?.Chapter,
                    headers.other?.Title,
                    chapterLabel,
                    rootEco,
                    opening?.name,
                    entry.eco,
                    nextNotes,
                    notation,
                    entry.name,
                ]
                    .filter(Boolean)
                    .join(" "),
            );
            if (path.length && (entry.lineId || !node.children.length)) {
                if (!node.children.length)
                    entry.name = openingChanged ? entry.name : opening?.name || entry.name;
                if (entry.lineId) entry.transpositionKey = transposedLineKey(trail, 0, side, index);
                leaves.push(entry);
            }
            const ownMove = sideToMove(node) === side;
            for (const [i, child] of node.children.entries()) {
                if (!child.move || !child.san) continue;
                const label = labelMove(node, child);
                const childEntry = walk(
                    child,
                    [...path, i],
                    `${uci} ${makeUci(child.move)}`.trim(),
                    `${moves} ${normalizeMoves(child.san)}`.trim(),
                    `${notation} ${label}`.trim(),
                    nextNotes,
                    ownMove && i !== 0 && child.san !== node.children[0]?.san
                        ? path.length
                        : lastAlternate,
                    !!positionKey && !!index.keysByFen.get(child.fen) && (answered || ownMove),
                    opening,
                    entry,
                    node,
                );
                entry.children.push(childEntry);
            }
            entry.end = leaves.length;
            trail.pop();
            return entry;
        }
        const tree = walk(root, [], "", "", "", "", -1, false);
        return {
            tree,
            chapterTitle,
            chapterLabel,
            side,
            byId,
            byPath,
            byPosition,
            leaves,
            annotated,
            trainingCatalog: lineCatalog(root, index),
            markedStart: headers.start,
        };
    },
);

// Collapse stretches of unnamed, unbranched moves. Positions remain addressable
// for search, bookmarks, the active board highlight and the transposition view.
export function displayChildren(entry: Entry, reveal?: string, named?: (entry: Entry) => boolean) {
    return entry.children.map((child) => {
        while (
            child.id !== reveal &&
            !named?.(child) &&
            child.children.length === 1 &&
            child.name === child.notation.split(" ").at(-1)
        ) {
            child = child.children[0];
        }
        return child;
    });
}

const sanToken = /^(?:o-o(?:-o)?|[kqrbn]?[a-h]?[1-8]?x?[a-h][1-8](?:=[qrbn])?)$/;

export function prepareSearch(query: string) {
    const words = normalize(query).trim().split(/\s+/).filter(Boolean);
    const sequence = normalizeMoves(query);
    const movesOnly =
        sequence.split(" ").length > 1 && sequence.split(" ").every((move) => sanToken.test(move));
    return (entry: Entry, aliases = "") => {
        if (movesOnly) return ` ${entry.moves} `.includes(` ${sequence} `);
        const text = aliases ? `${entry.search} ${normalize(aliases)}` : entry.search;
        return (
            words.every((word) => text.includes(word)) ||
            (!!sequence && entry.moves.includes(sequence))
        );
    };
}

export function matches(entry: Entry, query: string, alias?: string) {
    return prepareSearch(query)(entry, alias);
}

export function branchLines(
    chapter: Chapter,
    entry: Entry,
    leafOnly = false,
    anchor: number[] = [],
) {
    if (leafOnly && !entry.lineId) return [];
    const lines = collectLines(
        chapter.trainingCatalog,
        chapter.side,
        anchor,
        "practice",
        entry.path,
    );
    return leafOnly
        ? lines.filter(
              (line) =>
                  line.path.length === entry.path.length &&
                  line.path.every((step, i) => step === entry.path[i]),
          )
        : lines;
}
