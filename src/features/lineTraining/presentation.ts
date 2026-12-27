import { INITIAL_FEN } from "chessops/fen";
import { normalizeMoves, type Opening } from "@/features/repertoireExplorer/catalog";
import type { TreeNode } from "@/utils/treeReducer";

type Position = Pick<TreeNode, "fen" | "san">;

export function playedOpening(
    positions: readonly Position[],
    ply: number,
    openings: ReadonlyMap<string, Opening>,
) {
    const root = positions[0].fen.split(" ", 4).join(" ");
    if (root !== INITIAL_FEN.split(" ", 4).join(" ")) return undefined;
    // Opening names may identify a specific move. Look up only the path already
    // on the board, including any moves before a drill's marked starting point.
    let prefix = "";
    let opening: Opening | undefined;
    for (let i = 1; i <= ply; i++) {
        prefix += (i > 1 ? " " : "") + normalizeMoves(positions[i].san ?? "");
        opening = openings.get(prefix) ?? opening;
    }
    return opening;
}

export function playedMoveRows(positions: readonly Position[], start: number, ply: number) {
    const rows: { number: number; white?: string; black?: string }[] = [];
    for (let i = start + 1; i <= ply; i++) {
        const [, side, , , , fullMove] = positions[i - 1].fen.split(" ");
        const number = Number(fullMove) || 1;
        const previous = rows.at(-1);
        if (side === "b" && previous?.number === number && previous.white) {
            previous.black = positions[i].san ?? undefined;
        } else {
            rows.push(
                side === "b"
                    ? { number, black: positions[i].san ?? undefined }
                    : { number, white: positions[i].san ?? undefined },
            );
        }
    }
    return rows;
}
