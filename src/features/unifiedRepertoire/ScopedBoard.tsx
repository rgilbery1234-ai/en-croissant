import { useMemo, type RefObject } from "react";
import type { Color } from "chessops";
import Board from "@/components/boards/Board";
import { TreeStateContext } from "@/components/common/TreeStateContext";
import { createTreeStore } from "@/state/store/tree";
import { defaultTree } from "@/utils/treeReducer";

export default function ScopedBoard({
  boardRef,
  fen,
  color,
  movable,
  submit,
}: {
  boardRef: RefObject<HTMLDivElement | null>;
  fen: string;
  color: Color;
  movable: boolean;
  submit: (input: string) => void;
}) {
  const store = useMemo(() => {
    const tree = defaultTree(fen);
    tree.headers.orientation = color;
    return createTreeStore(undefined, tree);
  }, [fen, color]);
  return (
    <TreeStateContext.Provider value={store}>
      <Board
        boardRef={boardRef}
        editingMode={false}
        movable={movable ? "turn" : "none"}
        trainingMove={submit}
        hideTrainingAnswers
      />
    </TreeStateContext.Provider>
  );
}
