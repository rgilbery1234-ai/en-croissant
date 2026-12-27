// @vitest-environment node
import { Chess } from "chessops/chess";
import { makeFen } from "chessops/fen";
import { makeSan, parseSan } from "chessops/san";
import { describe, expect, it } from "vitest";
import { collectLines, lineCatalog } from "@/features/lineTraining/lines";
import { getPGN } from "@/utils/chess";
import { createNode, defaultTree, getNodeAtPath } from "@/utils/treeReducer";
import { displayChapterTitle, type HierarchyRow, simplifiedHierarchy } from "./hierarchy";
import { openings as openingBook } from "./openings";
import {
    type Entry,
    branchLines,
    displayChildren,
    indexChapter,
    matches,
    readOpenings,
} from "./catalog";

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
            const pool = branchLines(model, branch);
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

    it("reports the same eligible marked-start continuations as the practice queue", () => {
        const tree = fixture([
            "Nf3 d5 g3 Nf6 Bg2",
            "g3 d5 Nf3 Nf6 Bg2 e6 O-O Be7 d3",
            "g3 d5 Nf3 Nf6 Bg2 c5 O-O Nc6 d3",
        ]);
        tree.headers.start = [0, 0, 0, 0];
        const model = indexChapter({ ...tree, openings });
        const eligible = branchLines(model, model.tree, false, model.markedStart);
        expect(eligible).toHaveLength(2);
        expect(eligible.map((line) => line.id)).toEqual(
            collectLines(lineCatalog(tree.root), "white", tree.headers.start).map(
                (line) => line.id,
            ),
        );
        expect(model.leaves).toHaveLength(3);
        const short = model.leaves[0];
        expect(branchLines(model, short, true, model.markedStart)).toHaveLength(1);
    });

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

describe("simplified opening hierarchy", () => {
    const subtree = (row: HierarchyRow): HierarchyRow[] => [row, ...row.children.flatMap(subtree)];
    const project = (
        sequences: string[],
        customName = (_: Entry): string | undefined => undefined,
    ) => {
        const tree = fixture(sequences);
        tree.headers.event = "";
        const model = indexChapter({ ...tree, openings: openingBook });
        return { tree, model, outline: simplifiedHierarchy(model, { customName }) };
    };

    it.each([
        ["French Defense", "e4 e6 d4 d5 Nc3 Bb4 e5", ["c5 a3", "Ne7 a3"]],
        ["Sicilian Defense", "e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3", ["a6 Be3", "g6 Be3"]],
        ["Ruy Lopez", "e4 e5 Nf3 Nc6 Bb5 a6 Ba4 Nf6 O-O", ["Be7 Re1", "Nxe4 Re1"]],
    ] as const)(
        "folds the shared opening before the first genuine fork in %s",
        (name, prefix, continuations) => {
            const { tree, model, outline } = project(
                continuations.map((moves) => prefix + " " + moves),
            );
            expect(outline.name).toContain(name);
            expect(displayChapterTitle(model)).toContain(name);
            expect(tree.headers.event).toBe("");
            expect(outline.entry).toBe(model.tree);
            expect(outline.children).toHaveLength(2);
            expect(subtree(outline).filter((row) => row.children.length > 0)).toEqual([outline]);
            expect(subtree(outline).flatMap((row) => row.entry.lineId ?? [])).toEqual(
                model.leaves.map((leaf) => leaf.lineId),
            );
            expect(displayChildren(model.tree)[0].name).toBe("King's Pawn Game");
        },
    );

    it("uses the opening reached on a sole line while keeping its trainable leaf", () => {
        const { outline, model } = project(["e4 e6"]);
        expect(outline.name).toBe("French Defense");
        expect(outline.children).toHaveLength(1);
        expect(outline.children[0].entry.lineId).toBe(model.leaves[0].lineId);
    });

    it("keeps distinct openings and disambiguates branches with similar labels", () => {
        const { model, outline } = project([
            "e4 e6 d4 d5 Nc3 Bb4 e5 c5 a3",
            "e4 c5 Nf3 d6 d4 cxd4",
            "e4 e5 Nf3 Nc6 Bb5 a6",
            "d4 d5 c4 e6 Nc3 Nf6",
        ]);
        const rows = subtree(outline);
        expect(rows.filter((row) => row.entry.lineId)).toHaveLength(4);
        expect(rows.map((row) => row.name).join(" ")).toMatch(
            /French Defense.*Sicilian Defense.*Ruy Lopez/,
        );
        expect(outline.children).toHaveLength(2);
        for (const row of rows) {
            expect(model.byId.get(row.entry.id)).toBe(row.entry);
            expect(new Set(row.children.map((child) => child.name)).size).toBe(row.children.length);
        }
    });

    it("promotes named French variations across a generic move fork", () => {
        const { model, outline, tree } = project([
            "e4 e6 d4 d5 e5 c5",
            "e4 e6 d4 d5 exd5 exd5",
            "e4 e6 d4 d5 Nc3 Nf6",
            "e4 e6 Nf3 d5 Nc3 Nf6",
        ]);
        const names = outline.children.map((row) => row.name).join(" ");
        expect(names).toMatch(/Advance.*Exchange.*Classical/);
        expect(outline.children.every((row) => !/^2\.d4$/.test(row.name))).toBe(true);
        const projectedLeaves = subtree(outline).filter((row) => row.entry.lineId);
        expect(projectedLeaves.map((row) => row.entry)).toEqual(model.leaves);
        const wrapper = model.byPath.get("0,0,0")!;
        expect(branchLines(model, wrapper)).not.toHaveLength(0);
        const named = simplifiedHierarchy(model, {
            customName: (entry) => (entry === wrapper ? "My French fork" : undefined),
        });
        expect(subtree(named).some((row) => row.name === "My French fork")).toBe(true);
    });

    it("pins custom and revealed positions while reusing their original training identifiers", () => {
        const { tree, model } = project([
            "e4 e6 d4 d5 Nc3 Bb4 e5 c5 a3",
            "e4 e6 d4 d5 Nc3 Bb4 e5 Ne7 a3",
        ]);
        const named = model.byPath.get("0,0,0")!;
        const revealed = model.byPath.get("0,0,0,0,0")!;
        const outline = simplifiedHierarchy(model, {
            customName: (entry) => (entry === named ? "My French checkpoint" : undefined),
            reveal: revealed.id,
        });
        const rows = subtree(outline);
        expect(rows.find((row) => row.entry === named)?.name).toBe("My French checkpoint");
        expect(rows.some((row) => row.entry === revealed)).toBe(true);
        const ids = (entry: Entry) => branchLines(model, entry).map((line) => line.id);
        expect(ids(named)).toEqual(ids(model.tree));
        expect(ids(revealed)).toEqual(ids(model.tree));
        expect(model.byId.get(named.id)).toBe(named);
    });

    it("removes repeated 54-line groups and preserves a large annotated repertoire", () => {
        const prefix = "e4 e6 d4 d5 Nc3 Bb4 e5 c5 a3";
        const board = Chess.default();
        for (const san of prefix.split(" ")) board.play(parseSan(board, san)!);
        const legal = (pos: Chess) =>
            [...pos.allDests()].flatMap(([from, dests]) => [...dests].map((to) => ({ from, to })));
        const continuations = legal(board).flatMap((move) => {
            const next = board.clone();
            next.play(move);
            return legal(next).map((reply) => `${makeSan(board, move)} ${makeSan(next, reply)}`);
        });
        for (const count of [54, 500]) {
            const tree = fixture(
                continuations.slice(0, count).map((moves) => prefix + " " + moves),
            );
            tree.headers.event = "";
            getNodeAtPath(tree.root, Array(8).fill(0)).comment = "Shared annotated position";
            const pgn = () =>
                getPGN(tree.root, {
                    headers: tree.headers,
                    glyphs: true,
                    comments: true,
                    variations: true,
                    extraMarkups: true,
                });
            const before = pgn();
            const model = indexChapter({ ...tree, openings: openingBook });
            const outline = simplifiedHierarchy(model, { customName: () => undefined });
            const rows = subtree(outline);
            expect(model.leaves).toHaveLength(count);
            expect(outline.name).toContain("Winawer");
            expect(
                rows.filter(
                    (row) => row.children.length && row.entry.end - row.entry.start === count,
                ),
            ).toEqual([outline]);
            expect(rows.filter((row) => row.entry.lineId)).toHaveLength(count);
            expect(
                model.leaves.filter((leaf) => matches(leaf, "shared annotated position")),
            ).toHaveLength(count);
            expect(before).toContain("{Shared annotated position}");
            expect(pgn()).toBe(before);
        }
    });
});
