import { makeUci, type Color } from "chessops";
import { traceLinePath, type lineCatalog, type Line, savedLine } from "./lines";
import { transposedLineKey } from "./transpositions";

export function branchResetMatcher(
    catalog: ReturnType<typeof lineCatalog>,
    branch: number[],
    side: Color,
    merge: boolean,
    ids: Iterable<string>,
    knownBranchLines: readonly Line[] = [],
) {
    const { root, index } = catalog;
    const prefix = traceLinePath(root, branch)
        .slice(1)
        .map((node) => makeUci(node.move!))
        .join(" ");
    const parsed = new Map<string, { within: boolean; key?: string }>();
    function classify(id: string) {
        const existing = parsed.get(id);
        if (existing) return existing;
        let rootKey: string, moves: string;
        try {
            [rootKey, , moves] = JSON.parse(id) as [string, number, string];
            if (typeof moves !== "string") return { within: false };
        } catch {
            return { within: false };
        }
        const within =
            rootKey === index.keysByFen.get(root.fen) &&
            (moves === prefix || moves.startsWith(prefix + " "));
        const key = merge ? savedLine(catalog, side, id)?.transpositionKey : undefined;
        const result = { within, key };
        parsed.set(id, result);
        return result;
    }
    const keys = new Set<string>();
    if (merge) {
        for (const id of ids) {
            const { within, key } = classify(id);
            if (within && key) keys.add(key);
        }
        // A shared partial schedule can live solely on an equivalent move
        // order outside the branch. Compare saved start depths on this branch.
        const starts = new Set<number>();
        for (const id of ids) {
            if (classify(id).key) starts.add(JSON.parse(id)[1]);
        }
        for (const line of knownBranchLines) {
            for (const start of starts) {
                if (start >= line.path.length) continue;
                const key = transposedLineKey(line.nodes, start, side, index);
                if (key) keys.add(key);
            }
        }
    }
    return (id: string) => {
        const { within, key } = classify(id);
        return within || (key !== undefined && keys.has(key));
    };
}
