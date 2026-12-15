import { INITIAL_FEN, makeFen } from "chessops/fen";
import { parseSan } from "chessops/san";
import { Immer } from "immer";
import { memoize } from "proxy-memoize";
import { createEmptyCard } from "ts-fsrs";
import { describe, expect, it, vi } from "vitest";
import { commands } from "@/bindings";
import { buildFromTree, schedulePracticeReview } from "@/components/files/opening";
import { getMoveText, parsePGN } from "@/utils/chess";
import { positionFromFen } from "@/utils/chessops";
import {
    buildMoveTrainingCatalog,
    migrateLegacyCards,
    nextSavedContinuation,
    playedTrainingMove,
    requestedAlternative,
    reviewQueue,
} from "@/utils/moveTraining";
import {
    assignRepertoireMoveRole,
    exactNodeAtPath,
    primaryMoveIndex,
} from "@/utils/repertoireMoveRoles";
import { createNode, defaultTree, type TreeNode } from "@/utils/treeReducer";

const { produce } = new Immer({ autoFreeze: false });

function append(parent: TreeNode, ...line: string[]) {
    for (const san of line) {
        const [position] = positionFromFen(parent.fen);
        const move = position && parseSan(position, san);
        if (!position || !move) throw new Error(`Illegal fixture move ${san} from ${parent.fen}`);
        position.play(move);
        const node = createNode({
            fen: makeFen(position.toSetup()),
            move,
            san,
            halfMoves: parent.halfMoves + 1,
        });
        parent.children.push(node);
        parent = node;
    }
    return parent;
}

function italianFork() {
    const root = defaultTree().root;
    const fork = append(root, "e4", "e5");
    append(fork, "Nf3", "Nc6", "Bb5");
    append(fork, "Bc4", "Bc5", "d3");
    append(fork, "Qh5", "Nc6", "Bc4");
    return { root, fork, start: [0, 0] };
}

describe("alternative move training", () => {
    it("includes the assumed primary but leaves unclassified study branches out", () => {
        const { root, fork, start } = italianFork();
        assignRepertoireMoveRole(root, [0, 0, 2, 0, 0], "white", "alternative");
        expect(
            buildMoveTrainingCatalog(root, "white", start).moves.map((move) => move.san),
        ).toEqual(["Nf3", "Bb5"]);
        expect(requestedAlternative(root, "white", [...start, 1])).toBeUndefined();
        expect(requestedAlternative(root, "white", [0, 0, 2, 0, 0])?.san).toBe("Bc4");
        expect(exactNodeAtPath(root, [0, 9])).toBeUndefined();

        assignRepertoireMoveRole(root, [...start, 1], "white", "alternative");
        const catalog = buildMoveTrainingCatalog(root, "white", start);
        const [primary, alternative] = catalog.moves;
        expect(catalog.moves.map((move) => move.san)).toEqual(["Nf3", "Bc4", "Bb5", "d3"]);
        expect(playedTrainingMove(fork, catalog, primary, "f1c4", catalog.moves, "any")).toEqual({
            kind: "correct",
            move: alternative,
        });
        expect(playedTrainingMove(fork, catalog, primary, "f1c4", [primary], "primary").kind).toBe(
            "other",
        );
        expect(playedTrainingMove(fork, catalog, primary, "d1h5", catalog.moves, "any").kind).toBe(
            "incorrect",
        );
        expect(nextSavedContinuation(root, catalog, alternative, catalog.moves)?.san).toBe("d3");
        expect(nextSavedContinuation(root, catalog, alternative, [primary])).toBeUndefined();
    });

    it("reclassifies a primary without moving or deleting the annotated original line", () => {
        const { root, fork, start } = italianFork();
        fork.children[0].comment = "Main line notes";
        fork.children[0].annotations = ["!"];
        expect(assignRepertoireMoveRole(root, [...start, 1], "white", "primary")).toBe(true);
        expect(primaryMoveIndex(fork)).toBe(1);
        expect(fork.children.map(({ san, trainingRole }) => [san, trainingRole])).toEqual([
            ["Nf3", "study"],
            ["Bc4", "primary"],
            ["Qh5", undefined],
        ]);
        expect(fork.children[0].comment).toBe("Main line notes");
        expect(fork.children[0].annotations).toEqual(["!"]);
        expect(fork.children[0].children[0].san).toBe("Nc6");
        expect(buildFromTree(root, "white", []).find(({ fen }) => fen === fork.fen)?.answer).toBe(
            "Nf3",
        );
    });

    it("uses the side to move for Black and respects the marked start", () => {
        const root = defaultTree().root;
        const afterE4 = append(root, "e4");
        append(afterE4, "c5", "Nf3", "d6");
        append(afterE4, "e5", "Bc4", "Nc6");
        expect(assignRepertoireMoveRole(root, [0, 1], "white", "alternative")).toBe(false);
        expect(assignRepertoireMoveRole(root, [0, 1], "black", "alternative")).toBe(true);
        expect(buildMoveTrainingCatalog(root, "black", [0]).moves.map((move) => move.san)).toEqual([
            "c5",
            "e5",
            "d6",
            "Nc6",
        ]);
        expect(
            buildMoveTrainingCatalog(root, "black", [0, 1]).moves.map((move) => move.san),
        ).toEqual(["Nc6"]);
    });

    it("shares review identity across transpositions while following a saved source", () => {
        const root = defaultTree().root;
        const direct = append(root, "Nf3", "d5", "g3", "Nf6");
        const transposed = append(root, "g3", "d5", "Nf3", "Nf6");
        append(direct, "Bg2", "e6", "O-O");
        append(direct, "d3");
        append(transposed, "Bg2", "e6", "d3");
        append(transposed, "d3");
        expect(direct.fen).not.toBe(transposed.fen);
        assignRepertoireMoveRole(root, [1], "white", "alternative");
        assignRepertoireMoveRole(root, [0, 0, 0, 0, 1], "white", "study");
        assignRepertoireMoveRole(root, [1, 0, 0, 0, 1], "white", "alternative");

        const catalog = buildMoveTrainingCatalog(root, "white", []);
        const [bishop] = catalog.moves.filter((move) => move.san === "Bg2");
        expect(catalog.moves.filter((move) => move.san === "Bg2")).toHaveLength(1);
        expect(
            catalog.byPosition.get(bishop.position)?.filter((move) => move.san === "Bg2"),
        ).toHaveLength(2);
        expect(nextSavedContinuation(root, catalog, bishop, catalog.moves)?.san).toBe("O-O");
        expect(playedTrainingMove(direct, catalog, bishop, "d2d3", catalog.moves, "any").kind).toBe(
            "incorrect",
        );

        const directWithoutD3 = produce(root, (draft) => {
            exactNodeAtPath(draft, bishop.parentPath)?.children.pop();
        });
        const updatedCatalog = buildMoveTrainingCatalog(directWithoutD3, "white", []);
        const occurrence = exactNodeAtPath(directWithoutD3, bishop.parentPath)!;
        const accepted = playedTrainingMove(
            occurrence,
            updatedCatalog,
            bishop,
            "d2d3",
            updatedCatalog.moves,
            "any",
        );
        expect(accepted).toMatchObject({ kind: "correct", move: { parentPath: [1, 0, 0, 0] } });
    });

    it("retains castling and legal en passant rights while ignoring counters", () => {
        const id = (fen: string, san: string) => {
            const root = defaultTree(fen).root;
            append(root, san);
            return buildMoveTrainingCatalog(root, "white", []).moves[0].id;
        };
        const [placement] = INITIAL_FEN.split(" ");
        expect(id(INITIAL_FEN, "Nf3")).toBe(id(`${placement} w KQkq - 11 25`, "Nf3"));
        expect(id(INITIAL_FEN, "Nf3")).not.toBe(id(`${placement} w - - 0 1`, "Nf3"));
        const legal = "k7/8/8/3pP3/8/8/8/7K";
        expect(id(`${legal} w - d6 0 2`, "Kh2")).not.toBe(id(`${legal} w - - 0 2`, "Kh2"));
        const pinned = "k3r3/8/8/3pP3/8/8/8/4K3";
        expect(id(`${pinned} w - d6 0 2`, "Kd2")).toBe(id(`${pinned} w - - 0 2`, "Kd2"));
    });

    it("seeds only the matching legacy response and schedules alternatives independently", () => {
        const { root, fork, start } = italianFork();
        assignRepertoireMoveRole(root, [...start, 1], "white", "alternative");
        const [primary, alt] = buildMoveTrainingCatalog(root, "white", start).moves;
        const olderCard = { ...createEmptyCard(), reps: 2, last_review: new Date("2024-01-01") };
        const newerCard = { ...olderCard, reps: 4, last_review: new Date("2024-02-01") };
        const legacy = [
            { fen: fork.fen, answer: "Nf3", card: olderCard },
            { fen: fork.fen.replace(/0 2$/, "13 7"), answer: "Nf3", card: newerCard },
        ];
        const migrated = migrateLegacyCards(legacy);
        expect(migrated.get(primary.id)).toBe(newerCard);
        expect(migrated.has(alt.id)).toBe(false);
        const scheduled = schedulePracticeReview(createEmptyCard(), 3).card;
        expect(scheduled.reps).toBe(1);
        expect(migrated.get(primary.id)?.reps).toBe(4);
        expect(legacy[0].card.reps).toBe(2);
    });

    it("builds primary, any, all, and due-and-difficult review queues", () => {
        const { root, start } = italianFork();
        assignRepertoireMoveRole(root, [...start, 1], "white", "alternative");
        const catalog = buildMoveTrainingCatalog(root, "white", start);
        const [primary, alternative, later] = catalog.moves;
        const now = new Date("2025-01-01");
        const cardFor = (move: typeof primary) => ({
            ...createEmptyCard(new Date(move === later ? "2050-01-01" : "2024-01-01")),
            difficulty: move === alternative ? 8 : 5,
        });
        expect(reviewQueue(catalog.moves, "primary", cardFor, now)).toContain(primary);
        expect(reviewQueue(catalog.moves, "primary", cardFor, now)).not.toContain(alternative);
        expect(reviewQueue(catalog.moves, "any", cardFor, now)).not.toContain(alternative);
        expect(reviewQueue(catalog.moves, "all", cardFor, now)).toEqual(catalog.moves);
        expect(reviewQueue(catalog.moves, "smart", cardFor, now)[0]).toBe(alternative);
        expect(reviewQueue(catalog.moves, "smart", cardFor, now)).not.toContain(later);
    });

    it("reuses the catalog after notes change and invalidates it after a role edit", () => {
        const { root, start } = italianFork();
        const read = memoize((tree: TreeNode) => buildMoveTrainingCatalog(tree, "white", start));
        const before = read(root);
        const annotated = produce(root, (draft) => {
            exactNodeAtPath(draft, [...start, 1])!.comment = "An explanatory note";
        });
        expect(read(annotated)).toBe(before);
        const approved = produce(annotated, (draft) => {
            assignRepertoireMoveRole(draft, [...start, 1], "white", "alternative");
        });
        expect(read(approved)).not.toBe(before);
        expect(read(approved).moves.map((move) => move.san)).toContain("Bc4");
    });

    it("round-trips status markup alongside prose, NAGs and arrow markup", async () => {
        const lex = vi.spyOn(commands, "lexPgn").mockResolvedValue({
            status: "ok",
            data: [
                { type: "San", value: "e4" },
                { type: "Nag", value: "$1" },
                { type: "Nag", value: "$14" },
                { type: "Comment", value: "Preserve the note [%cal Ge2e4]" },
                { type: "Comment", value: "[%chessora_training alternative]" },
                { type: "Outcome", value: "*" },
            ],
        });
        try {
            const { root } = await parsePGN(
                "1. e4! $14 {Preserve the note [%cal Ge2e4]} {[%chessora_training alternative]} *",
            );
            const move = root.children[0];
            expect(move.trainingRole).toBe("alternative");
            expect(move.comment).toBe("Preserve the note");
            expect(move.shapes).toEqual([{ brush: "green", orig: "e2", dest: "e4" }]);
            const text = getMoveText(move, { glyphs: true, comments: true, extraMarkups: true });
            expect(text).toContain("e4! $14");
            expect(text).toContain("[%chessora_training alternative]");
            expect(text).toContain("[%cal Ge2e4]");
            expect(text).toContain("Preserve the note");
        } finally {
            lex.mockRestore();
        }
    });
});
