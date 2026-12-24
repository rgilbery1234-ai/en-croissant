// @vitest-environment node
import { Chess } from "chessops/chess";
import { makeFen } from "chessops/fen";
import { makeSan, parseSan } from "chessops/san";
import { describe, expect, it } from "vitest";
import { collectLines, lineCatalog } from "@/features/lineTraining/lines";
import { createNode, defaultTree, getNodeAtPath } from "@/utils/treeReducer";
import { branchLines, displayChildren, indexChapter, matches, readOpenings } from "./catalog";

const openings = readOpenings([
    "eco\tname\tpgn\nC00\tFrench Defense\t1. e4 e6\nC15\tFrench Defense: Winawer Variation\t1. e4 e6 2. d4 d5 3. Nc3 Bb4",
]);

function fixture(sequences: string[]) {
    const tree = defaultTree();
    tree.headers.event = "My French chapter";
    for (const sequence of sequences) {
        const board = Chess.default();
        let node = tree.root;
        for (const san of sequence.split(" ")) {
            const move = parseSan(board, san)!;
            const notation = makeSan(board, move);
            board.play(move);
            let child = node.children.find((candidate) => candidate.san === notation);
            if (!child) {
                child = createNode({
                    move,
                    san: notation,
                    fen: makeFen(board.toSetup()),
                    halfMoves: node.halfMoves + 1,
                });
                node.children.push(child);
            }
            node = child;
        }
    }
    return tree;
}

describe("repertoire explorer", () => {
    const sequences = [
        "e4 e6 d4 d5 Nc3 Bb4 e5 c5 a3",
        "e4 e6 d4 d5 Nc3 Bb4 e5 Ne7 a3",
        "e4 e6 d4 d5 Nc3 Nf6 e5",
    ];
    it("keeps named opening levels and the correct line counts", () => {
        const tree = fixture(sequences);
        const model = indexChapter({ ...tree, openings });
        const [french] = displayChildren(model.tree);
        expect(french.name).toBe("French Defense");
        const [fork] = displayChildren(french);
        expect(fork.notation).toContain("3.Nc3");
        const [winawer, classical] = displayChildren(fork);
        expect(winawer.name).toBe("French Defense: Winawer Variation");
        expect(winawer.end - winawer.start).toBe(2);
        expect(classical.end - classical.start).toBe(1);
        expect(model.tree.end).toBe(3);
    });

    it("matches titles, ECO, names, numbered or unnumbered SAN and local annotations", () => {
        const tree = fixture(sequences);
        const note = getNodeAtPath(tree.root, [0, 0, 0, 0, 0, 0, 0]);
        note.comment = "Préparer l'attaque";
        note.annotations = ["!"];
        const model = indexChapter({ ...tree, openings });
        const [line, other] = model.leaves;
        for (const query of [
            "my french chapter",
            "C15",
            "WINAW",
            "3. nc3 Bb4 4.e5",
            "NC3 BB4 e5",
            "preparer",
            "$1",
            "!",
        ]) {
            expect(matches(line, query)).toBe(true);
        }
        expect(matches(line, "e4 e6 c4")).toBe(false);
        expect(matches(line, "e6 e4")).toBe(false);
        expect(matches(line, "French Defence")).toBe(true);
        expect(matches(line, "local alias", "My local alias")).toBe(true);
        expect(model.annotated.map((e) => e.path)).toContainEqual([0, 0, 0, 0, 0, 0, 0]);
        expect(other.search).toContain("préparer".normalize("NFKD").replace(/\p{M}/gu, ""));
    });

    it("uses complete move orders for bookmarks and transpositions, including leaf occurrences", () => {
        const tree = fixture(["Nf3 d5 g3 Nf6 Bg2", "g3 d5 Nf3 Nf6"]);
        const model = indexChapter({ ...tree, openings });
        const direct = model.byPath.get("0,0,0,0")!;
        const other = model.byPath.get("1,0,0,0")!;
        expect(model.byPosition.get(direct.positionKey!)?.map((e) => e.id)).toEqual([
            direct.id,
            other.id,
        ]);
        expect(direct.id).not.toBe(other.id);
        const reordered = indexChapter({
            ...fixture(["g3 d5 Nf3 Nf6", "Nf3 d5 g3 Nf6 Bg2"]),
            openings,
        });
        expect(reordered.byId.get(direct.id)?.path).toEqual([1, 0, 0, 0]);
    });

    it.each(["white", "black"] as const)(
        "trains only the branch and reuses stored line IDs for %s",
        (side) => {
            const tree = fixture(sequences);
            tree.headers.orientation = side;
            const model = indexChapter({ ...tree, openings });
            const branch = model.byPath.get("0,0,0,0,0,0")!;
            const pool = branchLines(tree.root, model, branch);
            const shared = collectLines(lineCatalog(tree.root), side, [], "viewer");
            expect(pool).toHaveLength(side === "white" ? 2 : 1);
            for (const line of pool) {
                expect(line.path.slice(0, branch.path.length)).toEqual(branch.path);
                expect(shared.map((l) => l.id)).toContain(line.id);
                expect(line.start).toBe(0);
            }
            expect(model.leaves[1].manual).toBe(side === "black");
        },
    );

    it("reuses the chapter index with no tree edits and invalidates edited notes", () => {
        const tree = fixture(sequences);
        const first = indexChapter({ root: tree.root, headers: tree.headers, openings });
        expect(indexChapter({ root: tree.root, headers: tree.headers, openings })).toBe(first);
        const edited = { ...tree.root, comment: "A new explanatory note" };
        const second = indexChapter({ root: edited, headers: tree.headers, openings });
        expect(second).not.toBe(first);
        expect(matches(second.leaves[0], "explanatory")).toBe(true);
        expect(first.leaves[0].id).toBe(second.leaves[0].id);
    });
});
