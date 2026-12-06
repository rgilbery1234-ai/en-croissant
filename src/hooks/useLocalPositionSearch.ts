import type { LiveOpeningSearch } from "@/bindings";
import { useEffect, useState } from "react";
import type { LocalOptions } from "@/components/panels/database/DatabasePanel";
import { searchPosition } from "@/utils/db";

export function useLocalPositionSearch(
    options: LocalOptions | null,
    tab: string,
    includeGames: boolean,
    opening: LiveOpeningSearch | null = null,
) {
    const [attempt, setAttempt] = useState(0);
    const [delayed, setDelayed] = useState<LocalOptions | null>(null);
    const [state, setState] = useState<{
        options: LocalOptions;
        attempt: number;
        includeGames: boolean;
        data?: Awaited<ReturnType<typeof searchPosition>>;
        error?: string;
    }>();

    useEffect(() => {
        if (!options?.path) {
            setState(undefined);
            return;
        }
        const controller = new AbortController();
        const spinner = setTimeout(() => setDelayed(options), 100);
        const start = setTimeout(() => {
            searchPosition(options, tab, { signal: controller.signal, includeGames, opening }).then(
                (data) => {
                    if (!controller.signal.aborted)
                        setState({ options, attempt, includeGames, data });
                },
                (cause: unknown) => {
                    if (!controller.signal.aborted) {
                        setState({
                            options,
                            attempt,
                            includeGames,
                            error: cause instanceof Error ? cause.message : String(cause),
                        });
                    }
                },
            );
        }, 0);
        return () => {
            clearTimeout(start);
            clearTimeout(spinner);
            controller.abort();
        };
    }, [attempt, includeGames, opening, options, tab]);

    const current =
        state?.options === options &&
        state.attempt === attempt &&
        state.includeGames === includeGames
            ? state
            : undefined;
    return {
        data: current?.data,
        error: current?.error,
        isLoading: Boolean(options?.path && !current),
        showSpinner: !current && delayed === options,
        retry: () => setAttempt((previous) => previous + 1),
    };
}
