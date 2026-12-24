import type { Color } from "chessops";
import { useAtomValue } from "jotai";
import { useEffect, useId, useMemo } from "react";
import { referenceDbAtom } from "@/state/atoms";
import { searchPosition } from "@/utils/db";
import { type Line, sideToMove, type Weights } from "./lines";

// Warm only real opponent forks. Reuse the backend's cancellable, low-priority
// prefetch path. Never wait for it in a board event or during selection.
export function useLineWeights(lines: Line[], side: Color, enabled: boolean) {
    const db = useAtomValue(referenceDbAtom);
    const tab = useId();
    const { weights } = useMemo(() => ({ db, lines, weights: new Map() as Weights }), [db, lines]);
    useEffect(() => {
        if (!enabled || !db) return;
        const forks = new Map<string, Set<string>>();
        for (const { nodes, start } of lines) {
            for (let i = start; i < nodes.length - 1; i++) {
                const node = nodes[i];
                if (sideToMove(node) === side || weights.has(node.fen)) continue;
                const group = forks.get(node.fen) ?? new Set<string>();
                group.add(nodes[i + 1].san!);
                forks.set(node.fen, group);
            }
        }
        const controller = new AbortController();
        const signal = controller.signal;
        async function warm(path: string) {
            const lookup = (fen: string, cached: boolean) =>
                searchPosition(
                    { path, type: "exact", fen, color: "white", player: null, result: "any" },
                    tab + ":line-weights",
                    {
                        signal,
                        includeGames: false,
                        background: true,
                        opening: cached ? "prefetch_cached" : "prefetch",
                    },
                )
                    .then(([rows]) => {
                        if (!signal.aborted)
                            weights.set(
                                fen,
                                new Map(rows.map((r) => [r.move, r.white + r.black + r.draw])),
                            );
                        return true;
                    })
                    .catch(() => false);
            const misses: string[] = [];
            let budget = 32;
            for (const [fen, moves] of forks) {
                if (signal.aborted || document.hidden) return;
                if (!budget) break;
                if (moves.size < 2) continue;
                if (!(await lookup(fen, true))) misses.push(fen);
                budget--;
            }
            for (const fen of misses.slice(0, 2)) {
                if (signal.aborted || document.hidden) return;
                await lookup(fen, false);
            }
        }
        void warm(db);
        return () => controller.abort();
    }, [db, enabled, lines, side, tab, weights]);
    return weights;
}
