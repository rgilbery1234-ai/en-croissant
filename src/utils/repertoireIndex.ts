import type { Color } from "chessops";
import { makeFen } from "chessops/fen";
import { memoize } from "proxy-memoize";
import { positionFromFen } from "./chessops";
import { type TreeNode, treeIterator } from "./treeReducer";

const epd = { epd: true };

/** Canonical FEN without move counters, including only legally usable en passant. */
export function repertoirePositionKey(fen: string): string | undefined {
    const [position] = positionFromFen(fen);
    return position ? makeFen(position.toSetup(), epd) : undefined;
}

export type RepertoireMove = {
    san: string;
    target: string;
    parentPath: number[];
    childIndex: number;
};

type RepertoirePosition = {
    fen: string;
    turn: Color;
    path: number[];
    moves: Map<string, RepertoireMove>;
};

type RepertoireOccurrence = {
    key: string;
    fen: string;
    path: number[];
    answer: string;
};

// Retain paths and chess data only. Edits to notes, arrows and scores do not rebuild this index.
export const indexRepertoire = memoize((root: TreeNode) => {
    const positions = new Map<string, RepertoirePosition>();
    const keysByFen = new Map<string, string | undefined>();
    const pathsByFen = new Map<string, number[]>();
    const responses: RepertoireOccurrence[] = [];

    function keyFor(fen: string) {
        if (!keysByFen.has(fen)) keysByFen.set(fen, repertoirePositionKey(fen));
        return keysByFen.get(fen);
    }

    for (const { node, position: path } of treeIterator(root)) {
        const key = keyFor(node.fen);
        if (!key) continue;
        if (!pathsByFen.has(node.fen)) pathsByFen.set(node.fen, path);
        let entry = positions.get(key);
        if (!entry) {
            entry = {
                fen: node.fen,
                turn: key.split(" ", 2)[1] === "w" ? "white" : "black",
                path,
                moves: new Map(),
            };
            positions.set(key, entry);
        } else if (path.length < entry.path.length) {
            entry.path = path;
        }

        const answer = node.children[0]?.san;
        if (answer) responses.push({ key, fen: node.fen, path, answer });

        for (const [childIndex, child] of node.children.entries()) {
            if (!child.san) continue;
            const target = keyFor(child.fen);
            if (!target) continue;
            const saved = entry.moves.get(child.san);
            if (!saved || path.length < saved.parentPath.length) {
                entry.moves.set(child.san, {
                    san: child.san,
                    target,
                    parentPath: path,
                    childIndex,
                });
            }
        }
    }
    return { positions, keysByFen, pathsByFen, responses };
});

export type RepertoireIndex = ReturnType<typeof indexRepertoire>;

export function repertoireMovesAt(index: RepertoireIndex, node: TreeNode, path: number[]) {
    const moves = new Map<string, RepertoireMove>();
    // Retain the move order and destination of the current variation where it has that move.
    for (const [childIndex, child] of node.children.entries()) {
        const target = index.keysByFen.get(child.fen);
        if (child.san && target) {
            moves.set(child.san, { san: child.san, target, parentPath: path, childIndex });
        }
    }
    const key = index.keysByFen.get(node.fen);
    const transposed = key ? index.positions.get(key)?.moves : undefined;
    for (const [san, move] of transposed ?? []) {
        if (!moves.has(san)) moves.set(san, move);
    }
    return moves;
}
