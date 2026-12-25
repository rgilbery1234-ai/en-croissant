import { Immer } from "immer";
import { memoize } from "proxy-memoize";
import { describe, expect, it, vi } from "vitest";
import { createNotationSelection, indexNotationPositions } from "@/components/common/notationStore";
import { createTreeStore } from "@/state/store/tree";
import { stripClock } from "@/utils/chess";
import { defaultTree } from "@/utils/treeReducer";

const { produce } = new Immer({ autoFreeze: false });

describe("notation navigation", () => {
    it("notifies only the move cells whose selection or start marker changed", () => {
        const store = createTreeStore();
        const subscribe = createNotationSelection(store);
        const previous = vi.fn();
        const next = vi.fn();
        const other = vi.fn();
        store.getState().goToMove([0, 1]);
        const unsubscribePrevious = subscribe([0, 1], previous);
        const unsubscribeNext = subscribe([0, 0], next);
        const unsubscribeOther = subscribe([1], other);

        store.getState().goToMove([0, 0]);
        store.getState().goToMove([0, 0]);
        expect(previous).toHaveBeenCalledTimes(1);
        expect(next).toHaveBeenCalledTimes(1);
        expect(other).not.toHaveBeenCalled();

        store.setState((state) => ({ headers: { ...state.headers, start: [1] } }));
        expect(other).toHaveBeenCalledTimes(1);

        unsubscribePrevious();
        unsubscribeNext();
        unsubscribeOther();
        store.getState().goToMove([0, 1]);
        expect(previous).toHaveBeenCalledTimes(1);
        expect(next).toHaveBeenCalledTimes(1);
    });

    it("keeps the earliest move-order path and reuses it after non-structural edits", () => {
        const root = defaultTree().root;
        const placement = "rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR";
        const fen = `${placement} w KQkq - 0 2`;
        const samePosition = `${placement} w KQkq - 17 21`;
        const differentRights = `${placement} w - - 0 2`;
        const first = { ...root, fen, children: [] };
        const second = { ...root, fen: samePosition, children: [] };
        const third = { ...root, fen: differentRights, children: [] };
        const tree = { ...root, children: [{ ...root, children: [first] }, second, third] };
        const readIndex = memoize(indexNotationPositions);
        const index = readIndex(tree);
        expect(index.get(stripClock(samePosition))).toEqual([0, 0]);
        expect(index.get(stripClock(differentRights))).toEqual([2]);

        const remarked = produce(tree, (draft) => {
            draft.children[0].children[0].comment = "Saved note";
            draft.children[1].score = { value: { type: "cp", value: 37 }, wdl: null };
        });
        expect(readIndex(remarked)).toBe(index);

        const removed = produce(remarked, (draft) => {
            draft.children[0].children.splice(0, 1);
        });
        expect(readIndex(removed).get(stripClock(fen))).toEqual([1]);
    });
});
