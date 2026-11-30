import { makeFen } from "chessops/fen";
import { type Color } from "chessops";
import { uciNormalize } from "@/utils/chess";
import { positionFromFen } from "@/utils/chessops";
import { type TreeNode, type TreeState, treeIterator } from "@/utils/treeReducer";

export type Chapter = { ordinal: number; title: string; tree: TreeState };
export type SourceNode = { chapter: number; path: number[]; node: TreeNode };
export type Position = {
    fen: string;
    turn: Color;
    sources: SourceNode[];
    moves: Map<string, { san: string; sources: SourceNode[] }>;
};

export function positionKey(fen: string) {
    const [position] = positionFromFen(fen);
    return position ? keyOf(position) : undefined;
}

function keyOf(position: NonNullable<ReturnType<typeof positionFromFen>[0]>) {
    // chessops derives the en-passant field from legal captures when writing the setup.
    return makeFen(position.toSetup()).split(" ").slice(0, 4).join(" ");
}

export function indexChapters(chapters: readonly Chapter[], color: Color, from?: string) {
    const positions = new Map<string, Position>();
    const matching: SourceNode[] = [];
    for (const chapter of chapters) {
        if (chapter.tree.headers.orientation && chapter.tree.headers.orientation !== color)
            continue;
        const chapterStart = chapter.tree.headers.start ?? [];
        for (const { node, position: path } of treeIterator(chapter.tree.root)) {
            if (chapterStart.some((step, i) => step !== path[i]) && !from) continue;
            if (!from) {
                add(node, { chapter: chapter.ordinal, path, node });
                continue;
            }
            if (positionKey(node.fen) !== from) continue;
            matching.push({ chapter: chapter.ordinal, path, node });
        }
    }
    if (from) {
        for (const source of matching) {
            for (const { node, position: path } of treeIterator(source.node)) {
                add(node, { ...source, path: [...source.path, ...path], node });
            }
        }
    }
    return { positions, matching };

    function add(node: TreeNode, source: SourceNode) {
        const [position] = positionFromFen(node.fen);
        if (!position) return;
        const key = keyOf(position);
        let record = positions.get(key);
        if (!record) {
            record = { fen: node.fen, turn: position.turn, sources: [], moves: new Map() };
            positions.set(key, record);
        }
        if (
            from &&
            record.sources.some(
                (item) =>
                    item.chapter === source.chapter &&
                    item.path.join(",") === source.path.join(","),
            )
        )
            return;
        record.sources.push(source);
        node.children.forEach((child, i) => {
            if (!child.move || !child.san || !position.isLegal(child.move)) return;
            const uci = uciNormalize(position, child.move);
            const move = record!.moves.get(uci) ?? { san: child.san, sources: [] };
            move.sources.push({ chapter: source.chapter, path: [...source.path, i], node: child });
            record!.moves.set(uci, move);
        });
    }
}

export function coverageAt(
    index: Map<string, Position>,
    fen: string,
    openings: { move: string; white: number; black: number; draw: number }[],
    minGames: number,
) {
    const row = index.get(positionKey(fen) ?? "");
    const significant = openings
        .map((entry) => ({ ...entry, count: entry.white + entry.black + entry.draw }))
        .filter((entry) => entry.move !== "*" && entry.count >= minGames);
    const saved = [...(row?.moves.values() ?? [])];
    const covered = significant.filter((entry) =>
        saved.some(
            (move) =>
                move.san === entry.move &&
                move.sources.some(
                    (source) =>
                        (index.get(positionKey(source.node.fen) ?? "")?.moves.size ?? 0) > 0,
                ),
        ),
    );
    return {
        covered: covered.map((entry) => entry.move),
        missing: significant.filter((entry) => !covered.includes(entry)).map((entry) => entry.move),
        coveredGames: covered.reduce((sum, entry) => sum + entry.count, 0),
        totalGames: significant.reduce((sum, entry) => sum + entry.count, 0),
    };
}

// Union only compatible prefixes. Matching transpositions are selected as starting nodes,
// and descendants never switch to a separate source merely because their FENs match.
export function combinePrefixes(nodes: TreeNode[]): TreeNode | undefined {
    if (!nodes.length) return undefined;
    const root = { ...nodes[0], children: [] as TreeNode[] };
    const work = [{ output: root, sources: nodes }];
    while (work.length) {
        const { output, sources } = work.pop()!;
        const [position] = positionFromFen(output.fen);
        if (!position) continue;
        const continuations = new Map<string, TreeNode[]>();
        for (const source of sources) {
            for (const child of source.children) {
                if (!child.move || !position.isLegal(child.move)) continue;
                const key = uciNormalize(position, child.move);
                const group = continuations.get(key);
                if (group) group.push(child);
                else continuations.set(key, [child]);
            }
        }
        for (const sources of continuations.values()) {
            const child = { ...sources[0], children: [] as TreeNode[] };
            output.children.push(child);
            work.push({ output: child, sources });
        }
    }
    return root;
}
