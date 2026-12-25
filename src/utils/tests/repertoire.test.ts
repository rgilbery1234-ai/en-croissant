import { INITIAL_FEN, makeFen } from "chessops/fen";
import { makeSan, parseSan } from "chessops/san";
import { Immer } from "immer";
import { createEmptyCard } from "ts-fsrs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
    findPracticePositions,
    indexPracticeCards,
    practiceKey,
    practicePath,
    syncDeck,
} from "@/components/files/opening";
import { createPracticeStorage, type PracticeData } from "@/state/practiceStorage";
import { positionFromFen } from "../chessops";
import { searchPosition } from "../db";
import { computeTreeCoverage } from "../repertoire";
import { indexRepertoire, repertoireMovesAt, repertoirePositionKey } from "../repertoireIndex";
import { createNode, defaultTree, getNodeAtPath, type TreeNode } from "../treeReducer";

vi.mock("../db", () => ({ searchPosition: vi.fn() }));
const searchMock = vi.mocked(searchPosition);

const addLine = (root: TreeNode, line: string) => {
    let node = root;
    const path: number[] = [];
    const [board] = positionFromFen(root.fen);
    if (!board) throw new Error("Invalid fixture FEN");
    for (const san of line.split(" ").filter(Boolean)) {
        const move = parseSan(board, san);
        if (!move) throw new Error(`Illegal fixture move ${san} in ${line}`);
        const answer = makeSan(board, move);
        board.play(move);
        let index = node.children.findIndex((child) => child.san === answer);
        if (index < 0) {
            index = node.children.length;
            node.children.push(
                createNode({
                    move,
                    san: answer,
                    fen: makeFen(board.toSetup()),
                    halfMoves: node.halfMoves + 1,
                }),
            );
        }
        path.push(index);
        node = node.children[index];
    }
    return { node, path };
};

function mockDatabase(games: [line: string, count: number][]) {
    const counts = new Map<string, Map<string, number>>();
    for (const [line, count] of games) {
        const [board] = positionFromFen(INITIAL_FEN);
        if (!board) throw new Error("Invalid initial position");
        // A game contributes at most once at a given board position.
        const seen = new Set<string>();
        for (const san of [...line.split(" "), "*"]) {
            const key = makeFen(board.toSetup(), { epd: true });
            if (!seen.has(key)) {
                seen.add(key);
                const moves = counts.get(key) ?? new Map();
                moves.set(san, (moves.get(san) ?? 0) + count);
                counts.set(key, moves);
            }
            if (san !== "*") board.play(parseSan(board, san)!);
        }
    }
    searchMock.mockImplementation(async ({ fen }) => [
        Array.from(counts.get(repertoirePositionKey(fen)!) ?? [], ([move, white]) => ({
            move,
            white,
            black: 0,
            draw: 0,
        })),
        [],
    ]);
}

const coverageFor = (root: TreeNode, color: "white" | "black", at = root) =>
    computeTreeCoverage(
        indexRepertoire(root),
        repertoirePositionKey(at.fen)!,
        color,
        "fixture",
        1,
        {
            tab: "test",
            signal: new AbortController().signal,
        },
    );

const direct = "Nf3 d5 g3 Nf6";
const transposed = "g3 d5 Nf3 Nf6";
const prepared = "Bg2 e6 O-O";
const keyOf = ({ fen }: TreeNode) => repertoirePositionKey(fen)!;

beforeEach(() => vi.resetAllMocks());

describe("repertoire position identity", () => {
    it("ignores clocks and preserves the side to move and castling rights", () => {
        expect(repertoirePositionKey(INITIAL_FEN)).toBe(
            repertoirePositionKey(INITIAL_FEN.replace("0 1", "21 40")),
        );
        expect(repertoirePositionKey(INITIAL_FEN)).not.toBe(
            repertoirePositionKey(INITIAL_FEN.replace(" w ", " b ")),
        );
        expect(repertoirePositionKey(INITIAL_FEN)).not.toBe(
            repertoirePositionKey(INITIAL_FEN.replace("KQkq", "KQk")),
        );
        expect(repertoirePositionKey(INITIAL_FEN)).toBe(
            repertoirePositionKey(INITIAL_FEN.replace("KQkq", "HAha")),
        );
    });

    it("distinguishes legal en passant and ignores an unusable or pinned capture", () => {
        const available = "k7/8/8/3pP3/8/8/8/7K w - d6 0 2";
        const pinned = "k3r3/8/8/3pP3/8/8/8/4K3 w - d6 0 2";
        const unavailable = "k7/8/8/3p4/8/8/8/7K w - d6 0 2";
        expect(repertoirePositionKey(available)).not.toBe(
            repertoirePositionKey(available.replace("d6", "-")),
        );
        expect(repertoirePositionKey(pinned)).toBe(
            repertoirePositionKey(pinned.replace("d6", "-")),
        );
        expect(repertoirePositionKey(unavailable)).toBe(
            repertoirePositionKey(unavailable.replace("d6", "-")),
        );
    });

    it("reuses the lookup for annotations and replaces it for an actual move edit", () => {
        const { produce } = new Immer({ autoFreeze: false });
        const root = defaultTree().root;
        addLine(root, direct + " Bg2");
        const first = indexRepertoire(root);
        const annotated = produce(root, (draft) => {
            draft.children[0].comment = "Keep this note";
            draft.children[0].shapes.push({ orig: "e2", dest: "e4" });
        });
        expect(indexRepertoire(annotated)).toBe(first);
        const extended = produce(annotated, (draft) => {
            addLine(draft, transposed);
        });
        expect(indexRepertoire(extended)).not.toBe(first);
    });
});

describe("Build coverage", () => {
    it("recognizes a White continuation at a transposed leaf in either variation order", async () => {
        mockDatabase([
            [direct + " " + prepared, 6],
            [transposed + " Bg2 c5", 4],
        ]);
        const first = defaultTree().root;
        const leaf = addLine(first, transposed);
        const source = addLine(first, direct);
        addLine(first, direct + " " + prepared);
        expect(leaf.node.fen).not.toBe(source.node.fen);
        expect(keyOf(leaf.node)).toBe(keyOf(source.node));
        const borrowed = repertoireMovesAt(indexRepertoire(first), leaf.node, leaf.path).get("Bg2");
        expect(borrowed?.parentPath).toEqual(source.path);
        expect(leaf.node.children).toHaveLength(0);
        const baseline = await coverageFor(first, "white");
        expect(baseline.coverage.get(keyOf(first))).toBeCloseTo(0.6);
        expect(baseline.coverage.get(keyOf(leaf.node))).toBeCloseTo(0.6);
        const gap = keyOf(getNodeAtPath(first, [...source.path, 0]));
        expect(baseline.biggest).toBe(gap);
        expect(baseline.nearest.get(keyOf(leaf.node))).toEqual([gap]);
        const searched = searchMock.mock.calls.map(([{ fen }]) => repertoirePositionKey(fen));
        expect(new Set(searched).size).toBe(searched.length);

        const reordered = defaultTree().root;
        addLine(reordered, direct + " " + prepared);
        addLine(reordered, transposed);
        const second = await coverageFor(reordered, "white");
        expect(second.coverage).toEqual(baseline.coverage);
        expect(second.biggest).toBe(gap);
        expect(second.nearest.get(keyOf(leaf.node))).toEqual([gap]);
    });

    it("updates a transposed gap when a saved reply is added or removed using the same database", async () => {
        mockDatabase([
            [direct + " " + prepared, 6],
            [transposed + " Bg2 c5", 4],
        ]);
        const { produce } = new Immer({ autoFreeze: false });
        const root = defaultTree().root;
        addLine(root, direct + " " + prepared);
        const { node: start, path: startPath } = addLine(root, transposed);
        const original = await coverageFor(root, "white", start);
        expect(original.coverage.get(keyOf(start))).toBeCloseTo(0.6);
        expect(original.biggest).toBeDefined();

        const extended = produce(root, (draft) => {
            addLine(draft, transposed + " Bg2 c5");
        });
        const complete = await coverageFor(extended, "white", getNodeAtPath(extended, startPath));
        expect(complete.coverage.get(keyOf(start))).toBe(1);
        expect(complete.biggest).toBeUndefined();

        const removed = produce(extended, (draft) => {
            getNodeAtPath(draft, startPath).children.pop();
        });
        const recomputed = await coverageFor(removed, "white", getNodeAtPath(removed, startPath));
        expect(recomputed).toEqual(original);
    });

    it("combines significant White moves from separate occurrences in a Black repertoire", async () => {
        const root = defaultTree().root;
        addLine(root, direct + " Bg2 e6");
        const { node, path } = addLine(root, transposed + " d3 c5");
        const forkPath = path.slice(0, -2);
        const fork = getNodeAtPath(root, forkPath);
        expect([...repertoireMovesAt(indexRepertoire(root), fork, forkPath).keys()].sort()).toEqual(
            ["Bg2", "d3"],
        );
        mockDatabase([
            [direct + " Bg2 e6", 5],
            [transposed + " d3 c5", 3],
            [transposed + " c4 c6", 2],
        ]);
        const result = await coverageFor(root, "black", fork);
        expect(result.coverage.get(keyOf(fork))).toBeCloseTo(0.8);
        expect(result.coverage.get(keyOf(node))).toBe(1);
        expect(result.biggest).toBe(keyOf(fork));
    });

    it("uses the best saved reply at an own turn after reordering its alternatives", async () => {
        const root = defaultTree().root;
        addLine(root, "d4 d5");
        addLine(root, "e4 e5 Nf3");
        mockDatabase([
            ["d4 d5 c4", 5],
            ["e4 e5 Nf3", 5],
        ]);
        const first = await coverageFor(root, "white");
        const reversed = { ...root, children: [...root.children].reverse() };
        const second = await coverageFor(reversed, "white");
        expect(first.coverage.get(keyOf(root))).toBe(1);
        expect(second.coverage).toEqual(first.coverage);
        expect(first.biggest).toBeUndefined();
    });

    it("counts a fully saved repeat as covered and solves its weighted exits", async () => {
        const loop = "Nf3 Nf6 Ng1 Ng8";
        const closedTree = defaultTree().root;
        addLine(closedTree, loop);
        mockDatabase([[loop, 1000000]]);
        const closed = await coverageFor(closedTree, "white");
        expect(closed.coverage.get(keyOf(closedTree))).toBe(1);
        expect(closed.biggest).toBeUndefined();

        const root = defaultTree().root;
        addLine(root, loop);
        const preparedExit = addLine(root, "Nf3 e6");
        mockDatabase([
            ["Nf3 Nf6 Ng1 Ng8", 1000000],
            ["Nf3 e6", 1],
            ["Nf3 d5", 1],
        ]);
        const withExits = await coverageFor(root, "white");
        expect(withExits.coverage.get(keyOf(root))).toBeCloseTo(0.5, 9);
        expect(withExits.coverage.get(keyOf(preparedExit.node))).toBe(1);
        expect(withExits.biggest).toBe(keyOf(root.children[0]));
        expect(withExits.nearest.get(keyOf(root))).toEqual([keyOf(root.children[0])]);
    });
});

describe("Classic FSRS reconciliation", () => {
    const existingCard = (day: number, reps: number) => {
        const date = new Date(Date.UTC(2025, 0, day));
        return { ...createEmptyCard(date), last_review: date, reps };
    };

    it("deduplicates matching answers, preserves the latest schedule and keeps legacy logs and cards", () => {
        const root = defaultTree().root;
        const a = addLine(root, direct);
        const b = addLine(root, transposed);
        addLine(root, direct + " Bg2");
        addLine(root, transposed + " Bg2");
        const prompts = findPracticePositions(indexRepertoire(root), "white", []);
        const id = practiceKey(keyOf(a.node), "Bg2");
        const older = { fen: a.node.fen, answer: "Bg2", card: existingCard(1, 3) };
        const newer = { fen: b.node.fen, answer: "Bg2", card: existingCard(2, 5) };
        const log = {
            fen: a.node.fen,
            rating: 3,
            review: older.card.last_review,
        } as PracticeData["logs"][number];
        const { deck } = syncDeck({ positions: [older, newer], logs: [log] }, prompts);
        expect(
            deck.positions.filter(
                ({ fen, answer }) =>
                    repertoirePositionKey(fen) === keyOf(a.node) && answer === "Bg2",
            ),
        ).toHaveLength(1);
        expect(
            deck.positions.find(
                ({ fen, answer }) => practiceKey(repertoirePositionKey(fen)!, answer) === id,
            )?.card,
        ).toBe(newer.card);
        expect(deck.archivedPositions).toEqual([older]);
        expect(deck.logs).toEqual([log]);
        expect(practicePath(prompts, b.node.fen, "Bg2")).toEqual(a.path);
        expect(syncDeck(deck, prompts).deck).toBe(deck);
    });

    it("backs up schedules before migration and recovers them after a legacy rewrite", () => {
        const root = defaultTree().root;
        const a = addLine(root, direct);
        const b = addLine(root, transposed);
        addLine(root, direct + " Bg2");
        addLine(root, transposed + " Bg2");
        const prompts = findPracticePositions(indexRepertoire(root), "white", []);
        const older = { fen: b.node.fen, answer: "Bg2", card: existingCard(1, 3) };
        const newer = { fen: a.node.fen, answer: "Bg2", card: existingCard(2, 5) };
        const initial = { positions: [], logs: [] };
        const original = { positions: [older, newer], logs: [] };
        const raw = new Map([["deck-file-0", JSON.stringify(original)]]);
        const storage = createPracticeStorage({
            getItem: (key) => raw.get(key) ?? null,
            setItem: (key, value) => {
                raw.set(key, value);
            },
            removeItem: (key) => {
                raw.delete(key);
            },
        });
        const key = "deck-file-0";
        storage.setItem(key, syncDeck(storage.getItem(key, initial), prompts).deck);
        const backupKey = "fsrs-before-transpositions-v1:" + key;
        expect(raw.get(backupKey)).toBe(JSON.stringify(original.positions));

        const reviewed = { ...newer, card: existingCard(3, 6) };
        raw.set(key, JSON.stringify({ positions: [reviewed], logs: [] }));
        const upgraded = syncDeck(storage.getItem(key, initial), prompts).deck;
        expect(upgraded.positions.find(({ answer }) => answer === "Bg2")?.card).toEqual(
            JSON.parse(JSON.stringify(reviewed.card)),
        );
        expect(upgraded.archivedPositions).toEqual(JSON.parse(JSON.stringify([older])));
        storage.setItem(key, upgraded);
        expect(raw.get(backupKey)).toBe(JSON.stringify(original.positions));

        const unreviewed = { ...newer, card: createEmptyCard() };
        raw.set(key, JSON.stringify({ positions: [unreviewed], logs: [] }));
        expect(
            syncDeck(storage.getItem(key, initial), prompts).deck.positions.find(
                ({ answer }) => answer === "Bg2",
            )?.card,
        ).toEqual(JSON.parse(JSON.stringify(older.card)));
    });

    it("leaves the live deck intact if backing up the original schedules fails", () => {
        const original = JSON.stringify({
            positions: [{ fen: INITIAL_FEN, answer: "e4", card: existingCard(1, 3) }],
            logs: [],
        });
        const write = vi.fn(() => {
            throw new Error("Storage full");
        });
        const storage = createPracticeStorage({
            getItem: (key) => (key === "deck-file-0" ? original : null),
            setItem: write,
            removeItem: () => {},
        });
        expect(() =>
            storage.setItem("deck-file-0", { positions: [], logs: [], archivedPositions: [] }),
        ).toThrow("Storage full");
        expect(write).toHaveBeenCalledTimes(1);
        expect(write.mock.calls[0]).toEqual([
            "fsrs-before-transpositions-v1:deck-file-0",
            JSON.stringify(JSON.parse(original).positions),
        ]);
    });

    it("preserves both intended Black replies even when their stored FENs are identical", () => {
        const root = defaultTree().root;
        const first = "d4 d5 c4 e6 Nc3";
        const second = "c4 d5 d4 e6 Nc3";
        const a = addLine(root, first);
        const b = addLine(root, second);
        addLine(root, first + " Nf6");
        addLine(root, second + " Bb4");
        expect(a.node.fen).toBe(b.node.fen);
        const prompts = findPracticePositions(indexRepertoire(root), "black", []);
        const nf6 = { fen: a.node.fen, answer: "Nf6", card: existingCard(1, 2) };
        const bb4 = { fen: b.node.fen, answer: "Bb4", card: existingCard(2, 6) };
        const { deck } = syncDeck({ positions: [nf6, bb4], logs: [] }, prompts);
        const indices = indexPracticeCards(deck.positions);
        const key = keyOf(a.node);
        expect(deck.positions[indices.get(practiceKey(key, "Nf6"))!]).toBe(nf6);
        expect(deck.positions[indices.get(practiceKey(key, "Bb4"))!]).toBe(bb4);
        expect(practicePath(prompts, a.node.fen, "Nf6")).toEqual(a.path);
        expect(practicePath(prompts, a.node.fen, "Bb4")).toEqual(b.path);

        const shortened = defaultTree().root;
        addLine(shortened, first + " Nf6");
        const edited = syncDeck(
            deck,
            findPracticePositions(indexRepertoire(shortened), "black", []),
        ).deck;
        expect(edited.archivedPositions).toContain(bb4);
        const restored = syncDeck(edited, prompts).deck;
        expect(restored.positions).toContain(bb4);
        expect(restored.archivedPositions).not.toContain(bb4);
    });
});
