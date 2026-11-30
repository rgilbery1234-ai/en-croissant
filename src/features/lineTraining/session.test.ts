import { parsePgn, type Node, type PgnNodeData } from "chessops/pgn";
import najdorfPgn from "./najdorf.pgn?raw";
import { makeFen } from "chessops/fen";
import { makeSan, parseSan } from "chessops/san";
import { expect, test } from "vitest";
import { positionFromFen } from "@/utils/chessops";
import { defaultTree, type TreeNode } from "@/utils/treeReducer";
import {
    accuracy,
    currentNode,
    defaults,
    equalProbability,
    isPerfect,
    nodeAt,
    startSession,
    transition,
    type Preferences,
    type Session,
} from "./session";

function append(root: TreeNode, san: string): TreeNode {
    const [position] = positionFromFen(root.fen);
    if (!position) throw new Error(root.fen);
    const move = parseSan(position, san);
    if (!move) throw new Error(san);
    const existing = root.children.find((child) => child.san === san);
    if (existing) return existing;
    const canonical = makeSan(position, move);
    position.play(move);
    const child = {
        ...defaultTree(makeFen(position.toSetup())).root,
        move,
        san: canonical,
        halfMoves: root.halfMoves + 1,
    };
    root.children.push(child);
    return child;
}

function repertoire() {
    const root = defaultTree().root;
    const [game] = parsePgn(najdorfPgn);
    function build(node: TreeNode, pgnNode: Node<PgnNodeData>) {
        for (const child of pgnNode.children) {
            const saved = append(node, child.data.san);
            saved.comment = child.data.comments?.join(" ") ?? "";
            build(saved, child);
        }
    }
    build(root, game.moves);
    const start = nodeAt(root, Array(10).fill(0))!;
    return { root, start };
}

const begin = (node: TreeNode, preferences: Partial<Preferences> = {}, recent: string[] = []) =>
    startSession(node, "test", { ...defaults, ...preferences }, recent, 100, 0)!;
const play = (session: Session, input: string, random = 0) =>
    transition(session, { type: "move", input }, 200, random);
const opponent = (session: Session, random = 0) =>
    transition(session, { type: "opponent" }, 250, random);

test("starts at the selected Najdorf node, traverses nested branches, ends after the opponent and preserves the tree", () => {
    const { root, start } = repertoire();
    const snapshot = JSON.stringify(root);
    expect(nodeAt(root, Array(10).fill(0))).toBe(start);
    let session = begin(start);
    expect(currentNode(session)).toBe(start);
    expect(session.phase).toBe("user");
    session = opponent(play(session, "Bg5"), 0);
    session = opponent(play(session, "Qd2"));
    expect(session.phase).toBe("ended");
    expect(session.results[0].moves.map((move) => move.san)).toEqual(["Bg5", "e6", "Qd2", "Be7"]);
    expect(isPerfect(session.results[0])).toBe(true);
    expect(JSON.stringify(root)).toBe(snapshot);
});

test("Black starts with an opponent move and Bc4 line can finish on the user's move", () => {
    const { start } = repertoire();
    const black = begin(start, { color: "black" });
    expect(black.phase).toBe("opponent");
    expect(opponent(black, 0.99).line.moves[0].san).toBe("Bc4");
    const white = play(opponent(play(begin(start), "Bc4")), "Bb3");
    expect(white.results[0].completed).toBe(true);
    expect(white.results[0].moves.at(-1)?.san).toBe("Bb3");
});

test("equal probability partitions the random interval evenly and samples branches independently", () => {
    const { start } = repertoire();
    const outcomes = [0, 0.2, 0.34, 0.6, 0.67, 0.99].map(
        (sample) =>
            opponent(begin(start, { color: "black", avoidRecent: false }), sample).line.moves[0]
                .san,
    );
    expect(outcomes).toEqual(["Bg5", "Bg5", "Be3", "Be3", "Bc4", "Bc4"]);
    expect(equalProbability([], 0)).toBeUndefined();
    const turn = play(begin(start), "Bg5");
    expect(opponent(turn, 0).line.moves.at(-1)?.san).toBe("e6");
    expect(opponent(turn, 0.99).line.moves.at(-1)?.san).toBe("Nbd7");
});

test("differentiates illegal, outside-repertoire, and alternative moves without changing position", () => {
    const { start } = repertoire();
    const session = begin(start, { response: "main" });
    expect(play(session, "e2e7").line.feedback).toBe("illegal");
    expect(play(session, "h3").line.incorrect).toBe(1);
    const alternative = play(session, "Be3");
    expect(alternative.line.feedback).toBe("alternative");
    expect(alternative.line.incorrect).toBe(0);
    expect(currentNode(alternative)).toBe(start);
    expect(play(alternative, "Bg5").line.correct).toBe(0);
});

test("assigned responses vary and hint-assisted correct answers are counted separately", () => {
    const { start } = repertoire();
    const assigned = startSession(
        start,
        "test",
        { ...defaults, response: "assigned", mistake: "reveal" },
        [],
        100,
        0.8,
    )!;
    expect(play(assigned, "Be3").line.feedback).toBe("alternative");
    const revealed = play(assigned, "h3");
    expect(revealed.line.hint).toBe("Bc4");
    const repeatedHint = transition(revealed, { type: "hint" }, 210, 0);
    expect(repeatedHint).toBe(revealed);
    const solved = play(revealed, "Bc4");
    expect(solved.line.assistedCorrect).toBe(1);
    expect(solved.line.correct).toBe(0);
});

test("restart reuses the recorded opponent path and keeps mistakes", () => {
    const { start } = repertoire();
    const session = opponent(play(begin(start, { mistake: "restart" }), "Bg5"), 0.99);
    const restarted = play(session, "h3");
    expect(currentNode(restarted)).toBe(start);
    expect(restarted.line.incorrect).toBe(1);
    expect(restarted.line.restarts).toBe(1);
    expect(opponent(play(restarted, "Bg5"), 0).line.moves.at(-1)?.san).toBe("Nbd7");
});

test("recent avoidance varies available paths, falls back for a single path, and allows user alternatives", () => {
    const { start } = repertoire();
    const recent = [start.children[0].move!].map((move) => {
        const session = opponent(begin(start, { color: "black" }));
        expect(session.line.moves[0].index).toBe(0);
        expect(move).toBeTruthy();
        return session.line.moves[0].uci;
    });
    expect(opponent(begin(start, { color: "black" }, recent)).line.moves[0].san).toBe("Be3");
    const single = { ...start, children: [start.children[0]] };
    expect(opponent(begin(single, { color: "black" }, recent)).line.moves[0].san).toBe("Bg5");
    expect(play(begin(start, {}, recent), "Bg5").line.moves[0].san).toBe("Bg5");
});

test("custom FEN uses its own turn, invalid/empty starts are rejected and a pause excludes idle time", () => {
    const start = defaultTree("4k3/8/8/8/8/8/p7/4K3 b - - 0 25").root;
    expect(startSession(start, "test", defaults, [], 100, 0)).toBeNull();
    append(start, "a1=Q+");
    const session = begin(start, { color: "black" });
    const paused = transition(session, { type: "pause" }, 150, 0);
    expect(opponent(paused)).toBe(paused);
    const resumed = transition(paused, { type: "resume" }, 500, 0);
    const result = transition(resumed, { type: "move", input: "a2a1q" }, 550, 0).results[0];
    expect(result.elapsed).toBe(100);
    expect(result.completed).toBe(true);
    expect(accuracy(result.correct, result.answered)).toBe(100);
});

test("large unreached branches and identical FENs do not affect traversal", () => {
    const { start } = repertoire();
    const untouched = start.children[1];
    const duplicate = { ...start.children[1], children: [] };
    start.children[0].children.push(duplicate);
    const children = [...untouched.children];
    untouched.children = Array.from({ length: 10000 }, () => children[0]);
    const session = play(begin(start), "Bg5");
    expect(currentNode(session)).toBe(start.children[0]);
    expect(currentNode(session)).not.toBe(untouched);
});
