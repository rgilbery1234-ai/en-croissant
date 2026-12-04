import { useEffect, useState } from "react";
import type { LocalOptions } from "@/components/panels/database/DatabasePanel";
import { searchPosition } from "@/utils/db";

export function useLocalPositionSearch(
    options: LocalOptions | null,
    tab: string,
    includeGames: boolean,
) {
    const [attempt, setAttempt] = useState(0);
    const [state, setState] = useState<{
        options: LocalOptions;
        attempt: number;
        data?: Awaited<ReturnType<typeof searchPosition>>;
        error?: string;
    }>();

    useEffect(() => {
        if (!options?.path) {
            setState(undefined);
            return;
        }
        const controller = new AbortController();
        const start = setTimeout(() => {
            searchPosition(options, tab, { signal: controller.signal, includeGames }).then(
                (data) => {
                    if (!controller.signal.aborted) setState({ options, attempt, data });
                },
                (cause: unknown) => {
                    if (!controller.signal.aborted) {
                        setState({
                            options,
                            attempt,
                            error: cause instanceof Error ? cause.message : String(cause),
                        });
                    }
                },
            );
        }, 75);
        return () => {
            clearTimeout(start);
            controller.abort();
        };
    }, [attempt, includeGames, options, tab]);

    const current = state?.options === options && state.attempt === attempt ? state : undefined;
    return {
        data: current?.data,
        error: current?.error,
        isLoading: Boolean(options?.path && !current),
        retry: () => setAttempt((previous) => previous + 1),
    };
}
