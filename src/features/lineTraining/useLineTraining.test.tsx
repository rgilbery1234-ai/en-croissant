import { Provider } from "jotai";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createTreeStore } from "@/state/store/tree";
import { parseKeyboardMove } from "@/utils/chess";
import { useLineTraining, type Training } from "./useLineTraining";

let latest: Training;
let root: ReturnType<typeof createRoot>;
let element: HTMLElement;
const tree = createTreeStore();
const initial = tree.getState().root;
tree.getState().makeMove({ payload: parseKeyboardMove("e4", initial.fen)! });
tree.getState().makeMove({ payload: parseKeyboardMove("e5", tree.getState().currentNode().fen)! });
const repertoire = tree.getState().root;

function Harness({
  enabled = true,
  source = repertoire,
}: {
  enabled?: boolean;
  source?: typeof repertoire;
}) {
  latest = useLineTraining(source, "fixture", enabled, "black");
  return null;
}

function render(enabled = true, source = repertoire) {
  act(() =>
    root.render(
      <Provider>
        <Harness enabled={enabled} source={source} />
      </Provider>,
    ),
  );
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  localStorage.clear();
  element = document.createElement("div");
  document.body.append(element);
  root = createRoot(element);
  render();
  act(() => latest.selectLine());
});

afterEach(() => {
  act(() => root.unmount());
  element.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("opponent delay can pause, resume, and cannot play twice", () => {
  act(() => latest.start([]));
  expect(latest.session?.phase).toBe("opponent");
  act(() => latest.send({ type: "pause" }));
  act(() => vi.advanceTimersByTime(1000));
  expect(latest.session?.line.moves).toHaveLength(0);
  act(() => latest.send({ type: "resume" }));
  act(() => vi.advanceTimersByTime(1000));
  expect(latest.session?.line.moves.map((move) => move.san)).toEqual(["e4"]);
  act(() => {
    latest.send({ type: "move", input: "e5" });
    latest.send({ type: "move", input: "e5" });
  });
  expect(latest.session?.results).toHaveLength(1);
  expect(latest.session?.results[0].correct).toBe(1);
  expect(JSON.parse(localStorage.getItem("chessora-line-training-history")!)).toHaveLength(1);
});

test("changing repertoire cancels a scheduled move and records an abandoned line", () => {
  act(() => latest.start([]));
  render(true, initial);
  act(() => vi.advanceTimersByTime(1000));
  expect(latest.session?.results[0]).toMatchObject({ completed: false, moves: [] });
  expect(latest.active).toBe(false);
});

test("ending a session cancels the pending opponent and preference changes persist", () => {
  act(() => latest.setPreferences((previous) => ({ ...previous, delay: 750, count: 5 })));
  expect(JSON.parse(localStorage.getItem("chessora-line-training-preferences")!)).toMatchObject({
    delay: 750,
    count: 5,
  });
  act(() => latest.start([]));
  act(() => latest.send({ type: "end" }));
  act(() => vi.advanceTimersByTime(1000));
  expect(latest.session?.results[0]).toMatchObject({ completed: false, moves: [] });
});
