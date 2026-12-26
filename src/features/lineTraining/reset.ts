import { makeUci, type Color } from "chessops";
import { traceLinePath, type lineCatalog } from "./lines";
import { transposedLineKey } from "./transpositions";

export function branchResetMatcher(
    catalog: ReturnType<typeof lineCatalog>,
    branch: number[],
    side: Color,
    merge: boolean,
    ids: Iterable<string>,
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
        const [rootKey, start, moves] = JSON.parse(id) as [string, number, string];
        const within =
            rootKey === index.keysByFen.get(root.fen) &&
            (moves === prefix || moves.startsWith(prefix + " "));
        let key: string | undefined;
        if (merge && rootKey === index.keysByFen.get(root.fen)) {
            const nodes = [root];
            for (const uci of moves.split(" ")) {
                const child = nodes
                    .at(-1)!
                    .children.find((node) => node.move && makeUci(node.move) === uci);
                if (!child) break;
                nodes.push(child);
            }
            if (nodes.length === moves.split(" ").length + 1 && nodes[start]) {
                key = transposedLineKey(nodes, start, side, index);
            }
        }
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
    }
    return (id: string) => {
        const { within, key } = classify(id);
        return within || (key !== undefined && keys.has(key));
    };
}
