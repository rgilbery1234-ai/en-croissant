import { memoize } from "proxy-memoize";
import type { TreeStoreState } from "@/state/store/tree";
import { type CoverageRule, coverageGaps, solveCoverage } from "./coverageGraph";
import { searchPosition } from "./db";
import type { RepertoireIndex } from "./repertoireIndex";
import { type TreeNode, treeIterator } from "./treeReducer";

export type PositionMove = {
    san: string;
    games: number;
    frequency: number;
    white: number;
    draw: number;
    black: number;
    savedPath?: number[];
    coverage: number;
};

export async function computeTreeCoverage(
    index: RepertoireIndex,
    start: string,
    userColor: "white" | "black",
    dbPath: string,
    minGames: number,
    search: { tab: string; signal: AbortSignal },
) {
    const graph = new Map<string, CoverageRule>();
    const pending = new Set([start]);
    for (const key of pending) {
        search.signal.throwIfAborted();
        const position = index.positions.get(key);
        if (!position) continue;

        const [openings] = await searchPosition(
            {
                path: dbPath,
                type: "exact",
                fen: position.fen,
                color: "white",
                player: null,
                result: "any",
            },
            search.tab,
            { signal: search.signal, includeGames: false, background: true, opening: "learn" },
        );
        const total = openings.reduce((sum, line) => sum + line.white + line.draw + line.black, 0);
        const moves = openings
            .filter((line) => line.move !== "*")
            .map((line) => ({ san: line.move, games: line.white + line.draw + line.black }))
            .filter(({ games }) => games > 0);
        const rule: CoverageRule = {
            choose: position.turn === userColor,
            edges: [],
            missingWeight: 0,
            missingGames: 0,
        };

        if (total >= minGames && moves.length) {
            if (rule.choose) {
                // One playable saved reply suffices. Every reply gets its own visible coverage.
                rule.edges = [...position.moves.values()]
                    .sort((a, b) => a.san.localeCompare(b.san))
                    .map((move) => ({ target: move.target, weight: 1 }));
                if (!rule.edges.length) {
                    rule.missingWeight = 1;
                    rule.missingGames = total;
                }
            } else {
                const relevant = moves
                    .filter(({ games }) => games >= minGames)
                    .sort((a, b) => a.san.localeCompare(b.san));
                const relevantTotal = relevant.reduce((sum, { games }) => sum + games, 0);
                for (const { san, games } of relevant) {
                    const saved = position.moves.get(san);
                    if (saved) {
                        rule.edges.push({ target: saved.target, weight: games / relevantTotal });
                    } else {
                        rule.missingWeight += games / relevantTotal;
                        rule.missingGames = Math.max(rule.missingGames, games);
                    }
                }
            }
        }
        graph.set(key, rule);
        for (const edge of rule.edges) pending.add(edge.target);
    }
    search.signal.throwIfAborted();
    const { coverage, relevant } = solveCoverage(graph);
    const { nearest, biggest } = coverageGaps(relevant, start);
    return { coverage, nearest, biggest };
}

export type RepertoireCoverage = Awaited<ReturnType<typeof computeTreeCoverage>>;

function getTreeStats(root: TreeNode) {
    const iterator = treeIterator(root);
    const tree = Array.from(iterator);
    const total = tree.length - 1;
    const leafs = tree.filter((item) => item.node.children.length === 0).length;
    const depth = tree.reduce((acc, item) => {
        if (item.position.length > acc) {
            return item.position.length;
        }
        return acc;
    }, 0);
    return { total, leafs, depth };
}

export const getStats = memoize((store: TreeStoreState) => getTreeStats(store.root));
