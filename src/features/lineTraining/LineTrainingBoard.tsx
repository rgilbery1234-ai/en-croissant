import { useLayoutEffect, useState, type RefObject } from "react";
import Board from "@/components/boards/Board";
import { TreeStateContext } from "@/components/common/TreeStateContext";
import { createTreeStore } from "@/state/store/tree";
import { defaultTree, type GameHeaders } from "@/utils/treeReducer";
import { currentNode, type Session } from "./session";

function boardState(session: Session, headers: GameHeaders) {
  const node = currentNode(session);
  const hide = session.preferences.hide;
  return {
    ...defaultTree(node.fen),
    root: {
      ...node,
      children: [],
      score: hide ? null : node.score,
      shapes: hide ? [] : node.shapes,
      annotations: hide ? [] : node.annotations,
    },
    headers: { ...headers, orientation: session.preferences.color },
  };
}

export default function LineTrainingBoard({
  session,
  headers,
  boardRef,
  submit,
}: {
  session: Session;
  headers: GameHeaders;
  boardRef: RefObject<HTMLDivElement | null>;
  submit: (move: string) => void;
}) {
  const [store] = useState(() => createTreeStore(undefined, boardState(session, headers)));
  useLayoutEffect(() => {
    store.getState().setState(boardState(session, headers));
  }, [headers, session, store]);

  return (
    <TreeStateContext.Provider value={store}>
      <Board
        boardRef={boardRef}
        editingMode={false}
        movable={session.phase === "user" ? "turn" : "none"}
        trainingMove={submit}
        hideTrainingAnswers={session.preferences.hide}
      />
    </TreeStateContext.Provider>
  );
}
