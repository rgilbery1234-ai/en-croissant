import { anim } from "@lichess-org/chessground/anim";
import type { Key, Piece } from "@lichess-org/chessground/types";
import { afterEach, expect, test, vi } from "vitest";

function board() {
    let now = 10;
    const pending: FrameRequestCallback[] = [];
    const piece: Piece = { color: "white", role: "pawn" };
    const state = {
        pieces: new Map<Key, Piece>([["e2", piece]]),
        animation: { enabled: true, duration: 350 },
        dom: { destroyed: false, redraw: vi.fn(), redrawNow: vi.fn() },
    } as unknown as Parameters<typeof anim>[1];
    vi.spyOn(performance, "now").mockImplementation(() => now);
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
        pending.push(callback),
    );
    return {
        state,
        pending,
        move: (key: Key) =>
            anim((target) => {
                target.pieces = new Map([[key, piece]]);
            }, state),
        frame: (time: number) => {
            now = time;
            pending.shift()!(time);
        },
    };
}

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

test("rapid moves retarget a single animation frame with a shorter duration", () => {
    const cg = board();
    cg.move("e4");
    expect(cg.state.animation.current?.frequency).toBe(1 / 350);
    cg.frame(26);
    cg.move("e2");
    expect(cg.pending).toHaveLength(1);
    expect(cg.state.animation.current?.frequency).toBeGreaterThan(1 / 60);
    cg.move("e4");
    expect(cg.pending).toHaveLength(1);
    cg.frame(90);
    expect(cg.state.animation.current).toBeUndefined();
    expect([...cg.state.pieces.keys()]).toEqual(["e4"]);
    expect(cg.pending).toHaveLength(0);
});

test("reversing before the first frame clears the obsolete plan", () => {
    const cg = board();
    cg.move("e4");
    cg.move("e2");
    expect(cg.state.animation.current).toBeUndefined();
    cg.move("e4");
    expect(cg.pending).toHaveLength(1);
    cg.state.dom.destroyed = true;
    cg.frame(26);
    expect(cg.pending).toHaveLength(0);
});
