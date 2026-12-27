import { Provider } from "jotai";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TreeStateContext } from "@/components/common/TreeStateContext";
import { createTreeStore, type TreeStore } from "@/state/store/tree";
import { playSound } from "@/utils/sound";
import { loadDeck, loadLinePreferences, saveReview } from "./storage";
import { useLineTraining, type LineTraining } from "./useLineTraining";

vi.mock("@/utils/sound", () => ({ playSound: vi.fn() }));
vi.mock("./useLineWeights", () => ({ useLineWeights: () => new Map() }));
vi.mock("./storage", async (original) => ({
  ...(await original<typeof import("./storage")>()),
  loadDeck: vi.fn(async () => new Map()),
  saveReview: vi.fn(async () => {}),
  loadLinePreferences: vi.fn(async () => ({})),
  saveLinePreference: vi.fn(async () => {}),
}));

let root: Root;
let store: TreeStore;
let trainer: LineTraining;
function Host({ chapter }: { chapter: number }) {
  trainer = useLineTraining(true, "fixture", chapter);
  return null;
}
function render(chapter: number) {
  root.render(
    <Provider>
      <TreeStateContext.Provider value={store}>
        <Host chapter={chapter} />
      </TreeStateContext.Provider>
    </Provider>,
  );
}
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  localStorage.clear();
  store = createTreeStore();
  store.getState().makeMoves({ payload: ["e4", "c5", "Nf3"] });
  store.setState({ position: [0], dirty: false });
  vi.clearAllMocks();
  vi.mocked(loadDeck).mockResolvedValue(new Map());
  vi.mocked(loadLinePreferences).mockResolvedValue({});
  root = createRoot(document.createElement("div"));
  await act(async () => render(0));
  await act(async () => trainer.start(false));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
it.each(["stop", "chapter", "close"])(
  "invalidates a pending opponent reply on %s",
  async (action) => {
    const original = store.getState();
    const old = trainer.board!;
    await act(async () => old.play("e4"));
    expect(trainer.session?.run.phase).toBe("opponent");
    if (action === "stop") await act(async () => trainer.stop());
    if (action === "chapter") await act(async () => render(1));
    if (action === "close") await act(async () => root.unmount());
    await act(async () => {
      old.play("e4");
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(playSound).toHaveBeenCalledTimes(1);
    expect(saveReview).not.toHaveBeenCalled();
    expect(store.getState()).toBe(original);
    expect(action === "close" || !trainer.session).toBe(true);
  },
);
it("consumes a correct prompt and its rating exactly once, ignoring stale input", async () => {
  const move = trainer.board!.play;
  await act(async () => {
    move("e4");
    move("e4");
  });
  expect(trainer.board?.node.san).toBe("e4");
  expect(trainer.board?.unlocked).toBe(false);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(499);
  });
  expect(trainer.board?.node.san).toBe("e4");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
  expect(trainer.board?.node.san).toBe("c5");
  await act(async () => trainer.board!.play("Nf3"));
  expect(trainer.session?.run.phase).toBe("rate");
  const rate = trainer.rate;
  await act(async () => {
    rate(3);
    rate(4);
  });
  expect(saveReview).toHaveBeenCalledTimes(1);
  expect(playSound).toHaveBeenCalledTimes(3);
  expect(trainer.stats).toMatchObject({ Practiced: 1, correct: 1, Unseen: 0 });
  expect(store.getState().dirty).toBe(false);
  expect(store.getState().position).toEqual([0]);
});
it("keeps failed reviews retryable if persistent storage rejects the write", async () => {
  vi.mocked(saveReview).mockRejectedValueOnce(new Error("full"));
  await act(async () => trainer.board!.play("d4"));
  expect(trainer.session?.error).toContain("full");
  expect(trainer.stats.Unseen).toBe(1);
  await act(async () => {
    trainer.retrySave();
  });
  expect(trainer.session?.error).toBeUndefined();
  expect(trainer.stats.incorrect).toBe(1);
  expect(trainer.deck?.size).toBe(1);
});

it("retries the same saved line without consuming another slot", async () => {
  const line = trainer.session!.run.line;
  await act(async () => trainer.board!.play("d4"));
  expect(trainer.session?.missed).toEqual([line.id]);
  await act(async () => trainer.retry());
  expect(trainer.session).toMatchObject({ number: 1, total: 1, missed: [line.id] });
  expect(trainer.session!.run.line).toBe(line);
  expect(trainer.session!.run.mistakes).toEqual([]);
});

it("limits an explorer session to the supplied line IDs and treats unseen lines as distinct from due", async () => {
  const [line] = trainer.lines;
  await act(async () => trainer.stop());
  await act(async () => trainer.start(true, undefined, { lines: [line], dueOnly: true }));
  expect(trainer.session).toBeUndefined();
  await act(async () => trainer.start(true, undefined, { lines: [line], dueOnly: false }));
  expect(trainer.session?.total).toBe(1);
  expect(trainer.session?.run.line.id).toBe(line.id);
  await act(async () => trainer.board!.play("d4"));
  await act(async () => trainer.stop());
  await act(async () => vi.advanceTimersByTimeAsync(16 * 60 * 1000));
  await act(async () => trainer.start(true, undefined, { lines: [line], dueOnly: true }));
  expect(trainer.session?.run.line.id).toBe(line.id);
  expect(trainer.deck?.get(line.id)?.incorrect).toBe(1);
});

it("shares the explicit branch with the queue and never retargets it during study", async () => {
  await act(async () => {
    trainer.stop();
    store.getState().goToMove([]);
    store.getState().makeMoves({ payload: ["e4", "e5", "Nf3"] });
  });
  expect(trainer.lines).toHaveLength(2);
  const second = trainer.lines[1];
  await act(async () => trainer.selectBranch(second.path.slice(0, 2)));
  expect(trainer.lines.map((line) => line.id)).toEqual([second.id]);

  await act(async () => store.getState().goToMove([0, 0]));
  expect(trainer.lines.map((line) => line.id)).toEqual([second.id]);
  expect(trainer.selectedBranch).toEqual(second.path.slice(0, 2));
  await act(async () => trainer.start(true));
  expect(trainer.session?.run.line.id).toBe(second.id);

  await act(async () => {
    trainer.stop();
    trainer.selectBranch([], false);
  });
  expect(trainer.lines).toHaveLength(2);
  expect(trainer.selectedBranch).toBeUndefined();
  expect(store.getState().position).toEqual([0, 0]);
});

it("captures the board starting position until the user explicitly chooses it again", async () => {
  await act(async () => {
    trainer.stop();
    trainer.selectStartingPoint("current");
  });
  const [partial] = trainer.lines;
  expect(trainer.anchor).toEqual([0]);
  await act(async () => store.getState().goToMove([]));
  expect(trainer.anchor).toEqual([0]);
  expect(trainer.lines[0].id).toBe(partial.id);
  await act(async () => trainer.selectStartingPoint("current"));
  expect(trainer.anchor).toEqual([]);
  expect(trainer.lines[0].id).not.toBe(partial.id);
});

it("keeps marked starts through scope, chapter and provider changes and blocks an invalid mark", async () => {
  await act(async () => {
    trainer.stop();
    store.setState((old) => ({ headers: { ...old.headers, start: [0] } }));
    trainer.selectStartingPoint("marked");
  });
  const partial = trainer.lines[0].id;
  await act(async () => trainer.selectBranch([0, 0]));
  expect(trainer.settings.start).toBe("marked");
  expect(trainer.lines[0].id).toBe(partial);
  await act(async () => trainer.selectBranch([], false));
  const durableSettings = trainer.settings;
  await act(async () => root.unmount());
  localStorage.removeItem("line-practice-settings-v1");
  vi.mocked(loadLinePreferences).mockResolvedValue({ settings: durableSettings });
  root = createRoot(document.createElement("div"));
  await act(async () => render(1));
  expect(trainer.settings.start).toBe("marked");
  expect(trainer.lines[0].id).toBe(partial);
  await act(async () => store.setState((old) => ({ headers: { ...old.headers, start: [99] } })));
  expect(trainer.invalidMark).toBe(true);
  await act(async () => trainer.start(true));
  expect(trainer.session).toBeUndefined();
  expect(trainer.settings.start).toBe("marked");
});

it("All includes non-due cards and ignores the normal session cap without writing to FSRS", async () => {
  await act(async () => {
    trainer.stop();
    store.getState().goToMove([]);
    store.getState().makeMoves({ payload: ["e4", "e5", "Nf3"] });
    trainer.setSettings((settings) => ({ ...settings, limit: 1 }));
  });
  const [first] = trainer.lines;
  const { createEmptyCard } = await import("ts-fsrs");
  const card = createEmptyCard(new Date(Date.now() + 86400000));
  vi.mocked(loadDeck).mockResolvedValue(
    new Map([[first.id, { card, correct: 1, incorrect: 0, lastFailed: false }]]),
  );
  await act(async () => render(1));
  for (let i = 0; i < 2; i++) {
    await act(async () => trainer.start(true));
    expect(trainer.session?.total).toBe(2);
    expect(trainer.deck?.get(first.id)?.card).toBe(card);
    await act(async () => trainer.stop());
  }
  expect(saveReview).not.toHaveBeenCalled();
});

it("reviews only played moves and the correction, then repeats just the missed line", async () => {
  const original = store.getState();
  await act(async () => trainer.navigateReview("last"));
  expect(trainer.board?.node.san).toBeNull();
  await act(async () => trainer.board!.play("d4"));
  expect(saveReview).toHaveBeenCalledTimes(1);
  await act(async () => trainer.navigateReview("last"));
  expect(trainer.board?.node.san).toBe("e4");
  await act(async () => trainer.navigateReview("next"));
  await act(async () => trainer.board!.play("c5"));
  expect(trainer.board?.node.san).toBe("e4");
  expect(saveReview).toHaveBeenCalledTimes(1);
  expect(store.getState()).toBe(original);
  await act(async () => trainer.next());
  expect(trainer.summary?.missed).toHaveLength(1);
  await act(async () => trainer.repeat(true));
  expect(trainer.session?.total).toBe(1);
  expect(trainer.session?.run.phase).toBe("user");
  expect(saveReview).toHaveBeenCalledTimes(1);
});

it("starts a fresh queue after reopening and keeps a completed review", async () => {
  await act(async () => {
    trainer.stop();
    store.getState().goToMove([]);
    store.getState().makeMoves({ payload: ["e4", "e5", "Nf3"] });
    trainer.setSettings((settings) => ({ ...settings, method: "sequential" }));
  });
  await act(async () => trainer.start(true));
  await act(async () => trainer.board!.play("d4"));
  const [scope, { entry, record }] = vi.mocked(saveReview).mock.lastCall!;
  await act(async () => trainer.next());
  expect(trainer.session?.number).toBe(2);
  vi.mocked(loadDeck).mockResolvedValue(new Map([[record.id, entry]]));
  await act(async () => root.unmount());
  root = createRoot(document.createElement("div"));
  await act(async () => render(0));
  expect(trainer.scope).toBe(scope);
  expect(trainer.session).toBeUndefined();
  expect(trainer.deck?.get(record.id)).toEqual(entry);
  await act(async () => trainer.start(true));
  expect(trainer.session).toMatchObject({ number: 1, total: 2, reviewed: [], missed: [] });
  expect(trainer.session?.run.line.id).toBe(record.id);
  expect(saveReview).toHaveBeenCalledTimes(1);
});

it("stops without writing an unfinished attempt and can train a different scope right away", async () => {
  await act(async () => {
    trainer.stop();
    store.getState().goToMove([]);
    store.getState().makeMoves({ payload: ["e4", "e5", "Nf3"] });
  });
  const [first, second] = trainer.lines;
  await act(async () => trainer.start(true, first));
  expect(trainer.session?.total).toBe(1);
  expect(trainer.stats.Unseen).toBe(2);
  await act(async () => trainer.board!.play("d4"));
  const completed = trainer.deck?.get(first.id);
  expect(completed?.incorrect).toBe(1);
  await act(async () => {
    trainer.stop();
    const path = second.path.slice(0, 2);
    trainer.selectBranch(path);
    trainer.start(true, undefined, { lines: [second], path, dueOnly: false });
  });
  expect(trainer.session?.run.line.id).toBe(second.id);
  expect(trainer.error).toBe("");
  expect(trainer.deck?.get(first.id)).toBe(completed);
  await act(async () => trainer.stop());
  expect(saveReview).toHaveBeenCalledTimes(1);
});

it("restores an Explorer scope that passes through a repeated PGN move", async () => {
  const main = store.getState().root;
  const other = createTreeStore();
  other.getState().makeMoves({ payload: ["e4", "e5", "Nf3"] });
  await act(async () => {
    trainer.stop();
    store.setState({
      root: { ...main, children: [...main.children, ...other.getState().root.children] },
    });
  });
  await act(async () => trainer.selectBranch([1, 0], false));
  expect(trainer.selectedBranch).toEqual([1, 0]);
  await act(async () => trainer.start(true));
  expect(trainer.session?.total).toBe(1);
  expect(trainer.session?.run.line.nodes[2].san).toBe("e5");
  await act(async () => root.unmount());
  root = createRoot(document.createElement("div"));
  // Older preferences only saved SAN and have no occurrence path hint.
  vi.mocked(loadLinePreferences).mockResolvedValue({ branch: ["e4", "e5"] });
  await act(async () => render(0));
  expect(trainer.selectedBranch).toEqual([1, 0]);
  await act(async () => trainer.start(true));
  expect(trainer.session?.total).toBe(1);
  expect(trainer.session?.run.line.nodes[2].san).toBe("e5");
});
