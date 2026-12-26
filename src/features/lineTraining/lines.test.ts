import { INITIAL_FEN, makeFen } from "chessops/fen";
import { makeSan, parseSan } from "chessops/san";
import { describe, expect, it } from "vitest";
import { positionFromFen } from "@/utils/chessops";
import { createNode, defaultTree } from "@/utils/treeReducer";
import {
    begin,
    chooseLine,
    collectLines,
    type Deck,
    lineCatalog,
    lineStats,
    lineText,
    nextMove,
    review,
    status,
} from "./lines";
import { deckKey } from "./storage";
import { branchResetMatcher } from "./reset";
import { groupLineSchedules } from "./transpositions";

function fixture(sequences: readonly string[], fen = INITIAL_FEN) {
    const { root } = defaultTree(fen);
    for (const sequence of sequences) {
        let parent = root;
        const board = positionFromFen(fen)[0]!;
        for (const san of sequence.split(" ")) {
            const move = parseSan(board, san)!;
            const notation = makeSan(board, move);
            board.play(move);
            let child = parent.children.find((n) => n.san === notation);
            if (!child) {
                child = createNode({
                    move,
                    san: notation,
                    fen: makeFen(board.toSetup()),
                    halfMoves: parent.halfMoves + 1,
                });
                parent.children.push(child);
            }
            parent = child;
        }
    }
    return lineCatalog(root);
}

describe("saved line selection", () => {
    it("keeps the first user reply and all genuine opponent branches", () => {
        const tree = fixture(["e4 e5 Nf3", "e4 e5 Bc4", "e4 c5 Nf3", "d4 d5 c4"]);
        expect(collectLines(tree, "white", [], "viewer").map((l) => lineText(l))).toEqual([
            "1.e4 e5 2.Nf3",
            "1.e4 e5 2.Bc4",
            "1.e4 c5 2.Nf3",
            "1.d4 d5 2.c4",
        ]);
        expect(collectLines(tree, "white", []).map((l) => lineText(l))).toEqual([
            "1.e4 e5 2.Nf3",
            "1.e4 c5 2.Nf3",
        ]);
        expect(collectLines(tree, "black", []).map((l) => lineText(l))).toEqual([
            "1.e4 e5 2.Nf3",
            "1.e4 e5 2.Bc4",
            "1.d4 d5 2.c4",
        ]);
    });
    it("keeps both transposed move orders without crossing their suffixes", () => {
        const tree = fixture(["Nf3 d5 g3 Nf6 Bg2 c5", "g3 d5 Nf3 Nf6 Bg2 e6"]);
        const lines = collectLines(tree, "black", []);
        expect(lines.map((l) => lineText(l))).toEqual([
            "1.Nf3 d5 2.g3 Nf6 3.Bg2 c5",
            "1.g3 d5 2.Nf3 Nf6 3.Bg2 e6",
        ]);
        expect(lines[0].id).not.toBe(lines[1].id);
        const fromHere = collectLines(tree, "white", [0, 0, 0, 0]);
        expect(fromHere.map((l) => lineText(l, undefined, l.start))).toEqual([
            "3.Bg2 c5",
            "3.Bg2 e6",
        ]);
        expect(fromHere[0].id).not.toBe(lines[0].id);
        expect(begin(fromHere[0], "white").ply).toBe(4);
        // Starting as Black from here would ask the same question after Bg2.
        // Respect the selected occurrence rather than asking for a random reply.
        const black = collectLines(tree, "black", [1, 0, 0, 0]);
        expect(black.map((l) => lineText(l, undefined, l.start))).toEqual(["3.Bg2 e6"]);
    });
    it("starts at a transposed leaf without adding a move to the PGN", () => {
        const tree = fixture(["Nf3 d5 g3 Nf6", "g3 d5 Nf3 Nf6 Bg2"]);
        const before = JSON.stringify(tree.root);
        const [line] = collectLines(tree, "white", [0, 0, 0, 0]);
        expect(lineText(line, undefined, line.start)).toBe("3.Bg2");
        expect(nextMove(begin(line, "white"), "white", "strict", undefined, "Bg2").phase).toBe(
            "rate",
        );
        expect(JSON.stringify(tree.root)).toBe(before);
    });
    it("exits at real leaves, never loops to replay a repetition", () => {
        const tree = fixture(["Nf3 Nf6 Ng1 Ng8 Nf3 Nf6 Ng1 Ng8"]);
        const [line] = collectLines(tree, "white", []);
        expect(line.path).toHaveLength(8);
        expect(collectLines(tree, "white", line.path)).toHaveLength(0);
        expect(collectLines(tree, "white", line.path.slice(0, 4))).toHaveLength(1);
        expect(collectLines(tree, "white", [9])).toHaveLength(0);
        expect(collectLines(tree, "white", line.path.slice(0, 7))).toHaveLength(0);
    });
    it("allows a black-to-move custom root and saved castling", () => {
        const root = fixture(["O-O O-O-O"], "r3k2r/8/8/8/8/8/8/R3K2R b KQkq - 2 17");
        const [line] = collectLines(root, "black", []);
        expect(lineText(line)).toBe("17...O-O 18.O-O-O");
        expect(begin(line, "black").phase).toBe("user");
        expect(begin(line, "white").phase).toBe("opponent");
    });
    it("keeps identifiers stable through reordering and separates file, chapter, colour and starting FEN", () => {
        const a = collectLines(fixture(["e4 e5 Nf3", "e4 c5 Nf3"]), "white", []);
        const b = collectLines(fixture(["e4 c5 Nf3", "e4 e5 Nf3", "e4 e6 d4"]), "white", []);
        expect(a[0].path).not.toEqual(b[1].path);
        expect(a[0].id).toBe(b[1].id);
        expect(
            collectLines(fixture(["e4 e5 Nf3"], INITIAL_FEN.replace("KQkq", "Kq")), "white", [])[0]
                .id,
        ).not.toBe(a[0].id);
        expect(
            new Set([
                deckKey("a", 0, "white"),
                deckKey("a", 1, "white"),
                deckKey("a", 0, "black"),
                deckKey("b", 0, "white"),
            ]).size,
        ).toBe(4);
    });
    it("uses uniform branches, cached database weights, fallback and sequential ordering", () => {
        const lines = collectLines(
            fixture(["e4 c5 Nf3 d6", "e4 c5 Nf3 e6", "e4 e5 Nf3"]),
            "white",
            [],
        );
        const weights = new Map([
            [
                lines[0].nodes[1].fen,
                new Map([
                    ["c5", 90],
                    ["e5", 10],
                ]),
            ],
        ]);
        const pick = (method: "uniform" | "database" | "sequential", cached = true) =>
            chooseLine(lines, "white", method, new Map(), cached ? weights : new Map(), () => 0.6);
        expect(pick("uniform")).toBe(lines[2]);
        expect(pick("sequential")).toBe(lines[0]);
        expect(pick("database")).toBe(lines[1]);
        expect(pick("database", false)).toBe(lines[2]);
    });
});

describe("line runs and scheduling", () => {
    const lines = collectLines(fixture(["e4 e5 Nf3", "e4 c5 Nf3"]), "white", []);
    const start = begin(lines[0], "white");
    it("makes exactly one transition per input, guards turn and hides the remaining moves", () => {
        const opp = nextMove(start, "white", "strict", undefined, "e4");
        expect(opp.phase).toBe("opponent");
        expect(nextMove(opp, "white", "strict", undefined, "e4")).toBe(opp);
        const user = nextMove(opp, "white", "strict", undefined);
        expect(nextMove(user, "white", "strict", undefined)).toBe(user);
        expect(lineText(user.line, user.ply)).toBe("1.e4 e5");
        const done = nextMove(user, "white", "strict", undefined, "Nf3");
        expect(done.phase).toBe("rate");
        expect(nextMove(done, "white", "strict", undefined)).toBe(done);
        for (const grade of [1, 2, 3, 4] as const) {
            const { entry, record } = review(done, grade);
            expect(+entry.card.due).toBe(+done.ratings![grade].card.due);
            expect(record.log.rating).toBe(grade);
            expect(record.completed).toBe(true);
        }
    });
    it("strict fails immediately and cannot receive a passing grade", () => {
        const run = nextMove(start, "white", "strict", undefined, "d4");
        expect(run.phase).toBe("failed");
        expect(review(run, 1).record.completed).toBe(false);
        expect(run.feedback).toEqual({ expected: "e4", played: "d4", ply: 0 });
        expect(() => review(run, 3)).toThrow("Invalid line rating");
    });
    it("records learning mistakes, permits corrections and never awards assisted credit", () => {
        const wrong = nextMove(start, "white", "learning", undefined, "d4");
        expect(wrong.ply).toBe(0);
        for (const initial of [wrong, { ...start, assisted: true }]) {
            const corrected = nextMove(initial, "white", "learning", undefined, "e4");
            const user = nextMove(corrected, "white", "learning", undefined);
            const done = nextMove(user, "white", "learning", undefined, "Nf3");
            expect(done.phase).toBe("failed");
            expect(review(done, 1).record.completed).toBe(true);
            expect(review(done, 1).record.mistakes).toEqual(initial.mistakes);
            expect(() => review(done, 4)).toThrow("Invalid line rating");
        }
    });
    it("tracks due, unseen and difficult lines independently and prioritizes failed reviews", () => {
        const run = nextMove(begin(lines[1], "white"), "white", "strict", undefined, "a3");
        const { entry } = review(run, 1);
        const deck: Deck = new Map([[lines[1].id, entry]]);
        const due = +entry.card.due;
        expect(status(entry, due - 1)).toBe("Practiced");
        expect(lineStats(lines, deck, due)).toMatchObject({
            Due: 1,
            Unseen: 1,
            incorrect: 1,
            correct: 0,
        });
        expect(chooseLine(lines, "white", "adaptive", deck, new Map(), Math.random, due)).toBe(
            lines[1],
        );
        expect(deck.has(lines[0].id)).toBe(false);
    });
});

describe("transposed line training", () => {
    const white = ["e4 Nf6 Nf3 d6 d3 e5 Nc3", "e4 d6 Nf3 Nf6 d3 e5 Nc3"];
    const black = ["Nf3 d5 g3 Nf6 Bg2 e6", "g3 d5 Nf3 Nf6 Bg2 e6"];
    const grouped = (
        lines: ReturnType<typeof collectLines>,
        deck: Deck = new Map(),
        merge = true,
    ) => groupLineSchedules(lines, deck, merge, (line) => line.transpositionKey);

    it("groups actual White and Black transpositions without changing either saved move order", () => {
        for (const [moves, color] of [
            [white, "white"],
            [black, "black"],
        ] as const) {
            const tree = fixture(moves);
            const before = JSON.stringify(tree.root);
            const lines = collectLines(tree, color, []);
            expect(lines).toHaveLength(2);
            expect(lines[0].id).not.toBe(lines[1].id);
            expect(grouped(lines)).toEqual([{ line: lines[0], alternatives: [lines[1]] }]);
            expect(grouped(lines, new Map(), false)).toHaveLength(2);
            expect(JSON.stringify(tree.root)).toBe(before);
        }
    });

    it("resets shared move orders only when merging, while excluding unrelated lines", () => {
        const tree = fixture([...white, "e4 c5 Nf3 d6 d4"]);
        const lines = collectLines(tree, "white", []);
        const [first, second, other] = lines;
        const branch = first.path.slice(0, 2);
        const ids = lines.map(({ id }) => id);
        const merged = branchResetMatcher(tree, branch, "white", true, ids);
        const independent = branchResetMatcher(tree, branch, "white", false, ids);
        expect(ids.filter(merged)).toEqual([first.id, second.id]);
        expect(ids.filter(independent)).toEqual([first.id]);
        expect(merged(other.id)).toBe(false);
        const partial = collectLines(tree, "white", [0]);
        const external = partial.find(
            (line) => line.path[1] !== branch[1] && line.path[1] === second.path[1],
        )!;
        const fromAnotherStart = branchResetMatcher(
            tree,
            branch,
            "white",
            true,
            [external.id],
            [first],
        );
        expect(fromAnotherStart(external.id)).toBe(true);
    });

    it("keeps different trainee decisions and requires a shared playable continuation", () => {
        const distinct = fixture([...white, "d3 d6 Nf3 Nf6 e4 e5 Nc3"]);
        expect(grouped(collectLines(distinct, "white", [], "viewer"))).toHaveLength(2);
        const terminalOnly = fixture(["e4 Nf6 Nf3 d6", "e4 d6 Nf3 Nf6"]);
        expect(grouped(collectLines(terminalOnly, "white", []))).toHaveLength(2);
        const differentAnswers = fixture(["Nf3 d5 g3 Nf6 Bg2 c5", "g3 d5 Nf3 Nf6 Bg2 e6"]);
        expect(grouped(collectLines(differentAnswers, "black", []))).toHaveLength(2);
    });

    it("preserves each original schedule, uses the most recent review, and restores both on opt-out", () => {
        const tree = fixture(white);
        const [first, second] = collectLines(tree, "white", []);
        const earlier = new Date("2026-01-01");
        const later = new Date("2026-02-01");
        const deck: Deck = new Map(
            (
                [
                    [first, earlier],
                    [second, later],
                ] as const
            ).map(([line, time]) => {
                const failed = nextMove(
                    begin(line, "white"),
                    "white",
                    "strict",
                    undefined,
                    "a3",
                    time,
                );
                return [line.id, review(failed, 1).entry];
            }),
        );
        const before = structuredClone(deck);
        expect(grouped([first, second], deck)).toEqual([{ line: second, alternatives: [first] }]);
        expect(grouped([first, second], deck, false).map(({ line }) => line.id)).toEqual([
            first.id,
            second.id,
        ]);
        expect(deck).toEqual(before);
    });

    it("keeps an explicitly selected branch and partial start on their existing schedule IDs", () => {
        const tree = fixture([...white, "d4 d5 c4"]);
        const [first, second] = collectLines(tree, "white", []);
        const selected = second.path.slice(0, 2);
        expect(
            collectLines(tree, "white", [], "practice", selected).map((line) => line.id),
        ).toEqual([second.id]);
        const partial = collectLines(tree, "white", selected, "practice", selected);
        expect(partial).toHaveLength(1);
        expect(partial[0].id).not.toBe(second.id);
        expect(grouped([first, second, ...partial])).toHaveLength(2);
    });
});
