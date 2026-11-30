import { expect, test } from "vitest";
import { makeFen } from "chessops/fen";
import { positionFromFen } from "@/utils/chessops";
import { parseKeyboardMove } from "@/utils/chess";
import { defaultTree, type TreeNode } from "@/utils/treeReducer";
import { combinePrefixes, coverageAt, indexChapters, positionKey, type Chapter } from "./index";

function chapter(ordinal: number, moves: string, fen?: string): Chapter {
    const tree = defaultTree(fen);
    let current = tree.root;
    for (const san of moves.split(" ").filter(Boolean)) {
        const [position] = positionFromFen(current.fen);
        const move = parseKeyboardMove(san, current.fen)!;
        position!.play(move);
        const node = {
            ...defaultTree(makeFen(position!.toSetup())).root,
            move,
            san,
            comment: `Chapter ${ordinal}`,
        };
        current.children.push(node);
        current = node;
    }
    return { ordinal, title: `Chapter ${ordinal + 1}`, tree };
}

test("counter and irrelevant en passant variants normalize, but castling rights differ", () => {
    expect(positionKey("4k3/8/8/8/4P3/8/8/4K3 b - e3 0 1")).toBe(
        positionKey("4k3/8/8/8/4P3/8/8/4K3 b - - 15 31"),
    );
    expect(positionKey("4k3/8/8/8/8/8/8/4K2R w K - 0 1")).not.toBe(
        positionKey("4k3/8/8/8/8/8/8/4K2R w - - 0 1"),
    );
});

test.each([10, 100, 500, 1000, 5000])(
    "indexes %i chapters and combines each reply exactly once",
    (size) => {
        const chapters = Array.from({ length: size }, (_, i) =>
            chapter(i, i % 2 ? "e4 e5 Nf3" : "e4 c5 Nc3"),
        );
        const start = performance.now();
        const all = indexChapters(chapters, "white");
        const elapsed = performance.now() - start;
        const node = chapters[0].tree.root.children[0];
        const record = all.positions.get(positionKey(node.fen)!)!;
        expect(record.sources).toHaveLength(size);
        expect(record.moves.size).toBe(2);
        const selected = indexChapters(chapters.slice(0, 1), "white");
        expect(selected.positions.get(positionKey(node.fen)!)?.moves.size).toBe(1);
        const coverage = coverageAt(
            all.positions,
            node.fen,
            [
                { move: "c5", white: 60, black: 0, draw: 0 },
                { move: "e5", white: 40, black: 0, draw: 0 },
                { move: "e6", white: 25, black: 0, draw: 0 },
            ],
            1,
        );
        expect(coverage).toEqual({
            covered: ["c5", "e5"],
            missing: ["e6"],
            coveredGames: 100,
            totalGames: 125,
        });
        console.log(`${size} generated chapters indexed in ${elapsed.toFixed(1)} ms`);
    },
);

test("line prefix union keeps actual source continuations and ignores duplicate copies", () => {
    const chapters = [
        chapter(0, "Nf3 Nf6 Nc3 Nc6 e4"),
        chapter(1, "Nc3 Nc6 Nf3 Nf6 d4"),
        chapter(2, "Nf3 Nf6 Nc3 Nc6 e4"),
    ];
    const shared = chapters[0].tree.root.children[0].children[0].children[0].children[0];
    const index = indexChapters(chapters, "white", positionKey(shared.fen));
    expect(index.matching).toHaveLength(3);
    expect(
        combinePrefixes(index.matching.map((s) => s.node))?.children.map((child) => child.san),
    ).toEqual(["e4", "d4"]);
    const original = JSON.stringify(chapters);
    const root = combinePrefixes(chapters.map(({ tree }) => tree.root))!;
    const leaves: string[] = [];
    function visit(node: TreeNode, line: string[]) {
        if (!node.children.length) leaves.push(line.join(" "));
        for (const child of node.children) visit(child, [...line, child.san!]);
    }
    visit(root, []);
    expect(leaves).toEqual(["Nf3 Nf6 Nc3 Nc6 e4", "Nc3 Nc6 Nf3 Nf6 d4"]);
    expect(JSON.stringify(chapters)).toBe(original);
});
