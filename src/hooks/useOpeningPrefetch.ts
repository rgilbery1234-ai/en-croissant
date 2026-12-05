import { makeFen } from "chessops/fen";
import { parseSan } from "chessops/san";
import { useEffect } from "react";
import type { LiveOpeningSearch, PositionStats } from "@/bindings";
import type { LocalOptions } from "@/components/panels/database/DatabasePanel";
import { positionFromFen } from "@/utils/chessops";
import { searchPosition } from "@/utils/db";

const LOOKAHEAD_MS = 200;
const SCAN_IDLE_MS = 900;
const COLD_SHARE = 0.38;
const DEEP_SHARE = 0.3;

function candidates(fen: string, openings: PositionStats[], limit: number) {
    const [position] = positionFromFen(fen);
    if (!position) return [];
    const rows = openings
        .filter(({ move }) => move !== "*")
        .map(({ move, white, draw, black }) => ({ move, games: white + draw + black }))
        .sort((a, b) => b.games - a.games);
    const total = rows.reduce((sum, { games }) => sum + games, 0);
    return rows.slice(0, limit).flatMap(({ move, games }) => {
        const share = games / total;
        const played = parseSan(position, move);
        if (!played || games < 2 || share < 0.12) return [];
        const next = position.clone();
        next.play(played);
        return [{ fen: makeFen(next.toSetup()), share, games }];
    });
}

export function useOpeningPrefetch(
    options: LocalOptions | null,
    openings: PositionStats[],
    tab: string,
) {
    useEffect(() => {
        if (!options?.path || openings.length === 0) return;
        const controller = new AbortController();
        const { signal } = controller;
        let cold: ReturnType<typeof setTimeout> | undefined;

        async function lookup(fen: string, opening: LiveOpeningSearch) {
            if (!options || signal.aborted || document.visibilityState === "hidden") return;
            // A busy backend, obsolete guess, or cache miss is normal in this path.
            const result = await searchPosition({ ...options, fen }, tab, {
                signal,
                includeGames: false,
                background: true,
                opening,
            }).catch(() => undefined);
            return result?.[0];
        }

        const start = setTimeout(async () => {
            const [first, alternate] = candidates(options.fen, openings, 2);
            if (!first) return;

            const replies = await lookup(first.fen, "prefetch_cached");
            if (alternate) await lookup(alternate.fen, "prefetch_cached");

            // Only look two plies ahead when the first answer is already available and
            // the joint frequency makes one reply a sensible prediction.
            const child = replies && candidates(first.fen, replies, 1)[0];
            const deep = child && child.share * first.share >= DEEP_SHARE ? child : undefined;
            const deepHit = deep && (await lookup(deep.fen, "prefetch_cached"));
            if (signal.aborted) return;

            const guess = replies
                ? deep && !deepHit && deep.share * first.share >= COLD_SHARE
                    ? deep
                    : undefined
                : first.share >= COLD_SHARE
                  ? first
                  : undefined;
            if (guess && guess.games >= 16) {
                cold = setTimeout(
                    () => void lookup(guess.fen, "prefetch"),
                    SCAN_IDLE_MS - LOOKAHEAD_MS,
                );
            }
        }, LOOKAHEAD_MS);

        return () => {
            clearTimeout(start);
            clearTimeout(cold);
            controller.abort();
        };
    }, [options, openings, tab]);
}
