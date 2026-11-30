import type { Color } from "chessops";
import { atomWithStorage } from "jotai/utils";
import { useAtom } from "jotai";
import { useEffect, useMemo, useState } from "react";
import type { FileMetadata } from "@/components/files/file";
import type { TreeState } from "@/utils/treeReducer";
import { indexChapters, positionKey } from "./index";
import { loadChapters } from "./load";

export type Scope = "chapter" | "selected" | "entire" | "position";
const scopeAtom = atomWithStorage<Scope>("chessora-repertoire-scope", "chapter");

export function useScope(
    file: FileMetadata | undefined,
    ordinal: number,
    active: TreeState,
    fen: string,
    enabled: boolean,
) {
    const [scope, setScope] = useAtom(scopeAtom);
    const [selected, setSelected] = useState<string[]>([]);
    const [colorOverride, setColor] = useState<Color>();
    const [loaded, setLoaded] = useState<Awaited<ReturnType<typeof loadChapters>>>();
    const [loadedPath, setLoadedPath] = useState<string>();
    const [progress, setProgress] = useState(0);
    const [error, setError] = useState<string>();
    const [revision, setRevision] = useState(0);
    const color = colorOverride ?? active.headers.orientation ?? "white";
    const multi = Boolean(file && file.numGames > 1);
    const other = multi && scope !== "chapter";
    const path = file?.path;
    const chapterCount = file?.numGames ?? 0;

    useEffect(() => {
        if (!other || !enabled || !path) return;
        const controller = new AbortController();
        setError(undefined);
        setProgress(0);
        setLoadedPath(undefined);
        loadChapters(path, chapterCount, controller.signal, setProgress)
            .then((result) => {
                if (controller.signal.aborted) return;
                setLoaded(result);
                setLoadedPath(path);
            })
            .catch((cause) => {
                if (!controller.signal.aborted) setError(String(cause));
            });
        return () => controller.abort();
    }, [path, chapterCount, other, enabled, revision]);

    const chapters = loadedPath === path ? loaded : undefined;
    const eligible = useMemo(
        () =>
            chapters
                ?.filter(
                    (chapter) => scope !== "selected" || selected.includes(String(chapter.ordinal)),
                )
                .map((chapter) =>
                    chapter.ordinal === ordinal ? { ...chapter, tree: active } : chapter,
                )
                .filter(
                    (chapter) =>
                        chapter.tree.root.children.length > 0 &&
                        (!chapter.tree.headers.orientation ||
                            chapter.tree.headers.orientation === color),
                ),
        [chapters, scope, selected, ordinal, active, color],
    );
    const key = scope === "position" ? positionKey(fen) : undefined;
    const index = useMemo(
        () => (enabled && other && eligible ? indexChapters(eligible, color, key) : undefined),
        [enabled, other, eligible, color, key],
    );
    return {
        scope,
        setScope,
        selected,
        setSelected,
        color,
        setColor,
        multi,
        other,
        chapters,
        eligible,
        chapterCount,
        path,
        index,
        error,
        progress,
        loadAgain: () => setRevision((previous) => previous + 1),
    };
}

export type ScopeState = ReturnType<typeof useScope>;
