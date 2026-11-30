import { stat } from "@tauri-apps/plugin-fs";
import { commands } from "@/bindings";
import { parsePGN } from "@/utils/chess";
import { getGameName } from "@/utils/treeReducer";
import { unwrap } from "@/utils/unwrap";
import type { Chapter } from "./index";

let cached: { key: string; chapters: Chapter[] } | undefined;

export async function loadChapters(
    path: string,
    count: number,
    signal: AbortSignal,
    onProgress: (count: number) => void,
) {
    const before = await stat(path);
    const key = JSON.stringify([path, count, before.size, before.mtime?.getTime()]);
    if (cached?.key === key) {
        onProgress(cached.chapters.length);
        return cached.chapters;
    }
    const chapters: Chapter[] = [];
    for (let start = 0; start < count; start += 24) {
        signal.throwIfAborted();
        const end = Math.min(count - 1, start + 23);
        const games = unwrap(await commands.readGames(path, start, end));
        if (games.length !== end - start + 1)
            throw new Error("The PGN chapter count changed. Reopen the repertoire.");
        for (const [offset, game] of games.entries()) {
            signal.throwIfAborted();
            const tree = await parsePGN(game);
            chapters.push({ ordinal: start + offset, title: getGameName(tree.headers), tree });
        }
        onProgress(chapters.length);
        await new Promise((resolve) => setTimeout(resolve, 0));
    }
    const after = await stat(path);
    if (before.size !== after.size || before.mtime?.getTime() !== after.mtime?.getTime()) {
        throw new Error("The PGN changed during indexing. Reload the repertoire.");
    }
    signal.throwIfAborted();
    cached = { key, chapters };
    return chapters;
}
