import { makeSan } from "chessops/san";
import type { LineBoard } from "@/features/lineTraining/useLineTraining";
import { positionFromFen } from "@/utils/chessops";
import { Input } from "@mantine/core";
import { useContext, useState } from "react";
import { useStore } from "zustand";
import { parseKeyboardMove } from "@/utils/chess";
import type { TreeNode } from "@/utils/treeReducer";
import { TreeStateContext } from "../common/TreeStateContext";

export default function MoveInput({
  currentNode,
  lineBoard,
}: {
  currentNode: TreeNode;
  lineBoard?: LineBoard | null;
}) {
  const store = useContext(TreeStateContext)!;
  const makeMove = useStore(store, (s) => s.makeMove);
  const [move, setMove] = useState("");
  const [error, setError] = useState("");

  return (
    <Input
      disabled={!!lineBoard && !lineBoard.unlocked}
      placeholder="Enter move"
      size="xs"
      onChange={(e) => {
        setMove(e.currentTarget.value);
        setError("");
      }}
      error={error}
      value={move}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          const m = move.trim();
          if (m.length > 0) {
            const parsed = parseKeyboardMove(m, currentNode.fen);
            if (parsed) {
              if (lineBoard) {
                const [position] = positionFromFen(currentNode.fen);
                if (position && lineBoard.unlocked) lineBoard.play(makeSan(position, parsed));
              } else makeMove({ payload: parsed });
              setMove("");
            } else {
              setError("Invalid move");
            }
          }
        }
      }}
    />
  );
}
