import type { TreeStore } from "@/state/store/tree";
import { stripClock } from "@/utils/chess";
import { type TreeNode, treeIterator } from "@/utils/treeReducer";

// The depth-first walk visits the highest-priority path to each position first.
// Only read topology and FENs so a memoized index survives score and comment edits.
export function indexNotationPositions(root: TreeNode) {
    const paths = new Map<string, number[]>();
    for (const { node, position } of treeIterator(root)) {
        const key = stripClock(node.fen);
        if (!paths.has(key)) paths.set(key, position);
    }
    return paths;
}

export function createNotationSelection(store: TreeStore) {
    const listeners = new Map<string, Set<() => void>>();
    let unsubscribe: (() => void) | undefined;

    function notify(previous?: number[], next?: number[]) {
        if (previous === next) return;
        const previousKey = previous?.join(",");
        const nextKey = next?.join(",");
        if (previousKey === nextKey) return;
        if (previousKey !== undefined)
            listeners.get(previousKey)?.forEach((listener) => listener());
        if (nextKey !== undefined) listeners.get(nextKey)?.forEach((listener) => listener());
    }

    return (path: number[], listener: () => void) => {
        const key = path.join(",");
        const bucket = listeners.get(key) ?? new Set();
        listeners.set(key, bucket);
        bucket.add(listener);
        unsubscribe ??= store.subscribe((next, previous) => {
            notify(previous.position, next.position);
            notify(previous.headers.start, next.headers.start);
        });

        return () => {
            bucket.delete(listener);
            if (bucket.size === 0) listeners.delete(key);
            if (listeners.size === 0) {
                unsubscribe?.();
                unsubscribe = undefined;
            }
        };
    };
}
