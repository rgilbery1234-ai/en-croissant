import { join } from "@tauri-apps/api/path";
import { readDir, readTextFile } from "@tauri-apps/plugin-fs";
import { commands } from "@/bindings";
import type { FileMetadata } from "@/components/files/file";
import { parsePGN } from "@/utils/chess";
import { unwrap } from "@/utils/unwrap";

export async function readChapter(file: string, chapter: number) {
    const [pgn] = unwrap(await commands.readGames(file, chapter, chapter));
    if (!pgn) throw new Error("The chapter is no longer available.");
    return parsePGN(pgn);
}

// Use existing .info files to discover repertoires without creating sidecars.
export async function discoverRepertoires(dir: string, signal: AbortSignal) {
    const files: FileMetadata[] = [];
    const dirs = [dir];
    while (dirs.length) {
        signal.throwIfAborted();
        const parent = dirs.pop()!;
        const entries = await readDir(parent);
        const names = new Set(entries.filter((entry) => entry.isFile).map((entry) => entry.name));
        for (const entry of entries) {
            signal.throwIfAborted();
            if (entry.isSymlink) continue;
            if (entry.isDirectory) {
                dirs.push(await join(parent, entry.name));
                continue;
            }
            if (!entry.name.endsWith(".pgn")) continue;
            const name = entry.name.slice(0, -4);
            if (!names.has(name + ".info")) continue;
            try {
                const metadata = JSON.parse(await readTextFile(await join(parent, name + ".info")));
                if (metadata.type !== "repertoire") continue;
                const path = await join(parent, entry.name);
                files.push({
                    type: "file",
                    path,
                    name,
                    metadata,
                    lastModified: 0,
                    numGames: unwrap(await commands.countPgnGames(path)),
                });
            } catch {
                // A broken sidecar or vanished file must not prevent discovery.
            }
        }
    }
    return files.sort((a, b) => a.name.localeCompare(b.name));
}
