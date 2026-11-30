import { type Color } from "chessops";
import { uciNormalize } from "@/utils/chess";
import { parseSanOrUci, positionFromFen } from "@/utils/chessops";
import type { TreeNode } from "@/utils/treeReducer";

export const defaults = {
    color: "white" as Color,
    startFrom: "current" as "current" | "chapter",
    response: "any" as "any" | "main" | "assigned",
    mistake: "retry" as "retry" | "reveal" | "restart",
    count: 1,
    delay: 450,
    hide: true,
    avoidRecent: true,
};

export type Preferences = typeof defaults;
type Move = { index: number; node: TreeNode; uci: string };
type Played = { index: number; uci: string; san: string; ply: number };
export type LineResult = {
    moves: Played[];
    completed: boolean;
    answered: number;
    correct: number;
    incorrect: number;
    hints: number;
    skipped: number;
    assistedCorrect: number;
    elapsed: number;
    misses: Record<string, number>;
    date: number;
    restarts: number;
};
type Feedback = "illegal" | "outside" | "alternative";
type Line = {
    moves: Played[];
    replay: Played[];
    assigned?: number;
    feedback?: Feedback;
    hint?: string;
    attempted: boolean;
    assisted: boolean;
    restarts: number;
    answered: number;
    correct: number;
    incorrect: number;
    hints: number;
    skipped: number;
    assistedCorrect: number;
    misses: Record<string, number>;
    elapsed: number;
    since: number;
};
export type Session = {
    start: TreeNode;
    startKey: string;
    preferences: Preferences;
    phase: "user" | "opponent" | "paused" | "line" | "ended";
    line: Line;
    recent: string[];
    results: LineResult[];
};

export function nodeAt(root: TreeNode, path: readonly number[]): TreeNode | undefined {
    let node: TreeNode | undefined = root;
    for (const index of path) node = node?.children[index];
    return node;
}

function movesAt(node: TreeNode): Move[] {
    const [position] = positionFromFen(node.fen);
    if (!position) return [];
    return node.children.flatMap((child, index) =>
        child.move && child.san && position.isLegal(child.move)
            ? [{ index, node: child, uci: uciNormalize(position, child.move) }]
            : [],
    );
}

export function currentNode(session: Session) {
    return (
        nodeAt(
            session.start,
            session.line.moves.map((move) => move.index),
        ) ?? session.start
    );
}

export function equalProbability<T>(choices: readonly T[], random: number): T | undefined {
    return choices[Math.min(choices.length - 1, Math.floor(random * choices.length))];
}

function pick(session: Session, choices: Move[], random: number) {
    const played = session.line.moves;
    const replay = session.line.replay;
    if (played.every((move, index) => move.uci === replay[index]?.uci)) {
        const saved = choices.find((move) => move.uci === replay[played.length]?.uci);
        if (saved) return saved;
    }
    const recent = session.recent;
    if (
        session.preferences.avoidRecent &&
        choices.length > 1 &&
        played.every((move, index) => move.uci === recent[index])
    ) {
        const alternatives = choices.filter((move) => move.uci !== recent[played.length]);
        return equalProbability(alternatives.length ? alternatives : choices, random);
    }
    return equalProbability(choices, random);
}

function newLine(now: number, replay: Played[] = []): Line {
    return {
        moves: [],
        replay,
        attempted: false,
        assisted: false,
        restarts: 0,
        answered: 0,
        correct: 0,
        incorrect: 0,
        hints: 0,
        skipped: 0,
        assistedCorrect: 0,
        misses: {},
        elapsed: 0,
        since: now,
    };
}

function finish(session: Session, completed: boolean, now: number, ended = false): Session {
    const {
        moves,
        answered,
        correct,
        incorrect,
        hints,
        skipped,
        assistedCorrect,
        restarts,
        misses,
        elapsed,
        since,
    } = session.line;
    const result = {
        moves,
        completed,
        answered,
        correct,
        incorrect,
        hints,
        skipped,
        assistedCorrect,
        restarts,
        misses,
        elapsed: elapsed + (session.phase === "paused" ? 0 : Math.max(0, now - since)),
        date: now,
    };
    const results = [...session.results, result];
    return {
        ...session,
        results,
        recent: completed ? moves.map((move) => move.uci) : session.recent,
        phase:
            ended ||
            (session.preferences.count > 0 &&
                results.filter((line) => line.completed).length >= session.preferences.count)
                ? "ended"
                : "line",
    };
}

function enter(session: Session, random: number, now: number): Session {
    const node = currentNode(session);
    if (node.children.length === 0) return finish(session, true, now);
    const choices = movesAt(node);
    const [position] = positionFromFen(node.fen);
    if (!position || choices.length === 0) return finish(session, false, now);
    if (position.turn !== session.preferences.color) return { ...session, phase: "opponent" };
    return {
        ...session,
        phase: "user",
        line: {
            ...session.line,
            assigned:
                session.preferences.response === "assigned"
                    ? pick(session, choices, random)?.index
                    : undefined,
        },
    };
}

export function startSession(
    start: TreeNode,
    startKey: string,
    preferences: Preferences,
    recent: string[],
    now: number,
    random: number,
): Session | null {
    if (!movesAt(start).length) return null;
    return enter(
        { start, startKey, preferences, phase: "user", line: newLine(now), recent, results: [] },
        random,
        now,
    );
}

function permitted(session: Session, choices: Move[]) {
    if (session.preferences.response === "any") return choices;
    if (session.preferences.response === "main") return choices.slice(0, 1);
    return choices.filter((move) => move.index === session.line.assigned);
}

function playedMove(move: Move): Played {
    return { index: move.index, uci: move.uci, san: move.node.san!, ply: move.node.halfMoves };
}

function advance(session: Session, move: Move, now: number, random: number): Session {
    const { line } = session;
    // A PGN tree is acyclic. Reject an accidental object cycle in the active path.
    let ancestor = session.start;
    for (const step of line.moves) {
        if (ancestor === move.node) return finish(session, false, now);
        ancestor = ancestor.children[step.index];
    }
    if (ancestor === move.node) return finish(session, false, now);
    return enter(
        {
            ...session,
            line: {
                ...line,
                attempted: false,
                assisted: false,
                feedback: undefined,
                hint: undefined,
                moves: [...line.moves, playedMove(move)],
                assigned: undefined,
            },
        },
        random,
        now,
    );
}

type Action =
    | { type: "move"; input: string }
    | {
          type:
              | "opponent"
              | "pause"
              | "resume"
              | "hint"
              | "skip"
              | "restart"
              | "next"
              | "end"
              | "changed";
      }
    | { type: "replay"; result: LineResult };

export function transition(session: Session, action: Action, now: number, random: number): Session {
    const { line, phase } = session;
    if (action.type === "end" || action.type === "changed") {
        if (phase === "ended") return session;
        if (phase === "line") return { ...session, phase: "ended" };
        return finish(session, false, now, true);
    }
    if (action.type === "replay" && (phase === "line" || phase === "ended")) {
        return enter({ ...session, line: newLine(now, action.result.moves) }, random, now);
    }
    if (action.type === "next" && phase === "line") {
        return enter({ ...session, line: newLine(now) }, random, now);
    }
    if (action.type === "pause" && (phase === "user" || phase === "opponent")) {
        return {
            ...session,
            phase: "paused",
            line: { ...line, elapsed: line.elapsed + now - line.since },
        };
    }
    if (action.type === "resume" && phase === "paused") {
        const resumed = enter({ ...session, line: { ...line, since: now } }, random, now);
        return { ...resumed, line: { ...resumed.line, assigned: line.assigned } };
    }
    const active = phase === "opponent" || phase === "user" || phase === "paused";
    if (action.type === "restart" && active) {
        const assigned = movesAt(currentNode(session)).find((move) => move.index === line.assigned);
        const path = assigned ? [...line.moves, playedMove(assigned)] : line.moves;
        const stillOnReplay = path.every((move, index) => move.uci === line.replay[index]?.uci);
        const replay = stillOnReplay && path.length < line.replay.length ? line.replay : path;
        return enter(
            {
                ...session,
                line: {
                    ...line,
                    moves: [],
                    replay,
                    restarts: line.restarts + 1,
                    attempted: false,
                    assisted: false,
                    hint: undefined,
                    feedback: undefined,
                    elapsed: line.elapsed + (phase === "paused" ? 0 : now - line.since),
                    since: now,
                },
            },
            random,
            now,
        );
    }
    if (!active || phase === "paused") return session;
    const node = currentNode(session);
    const choices = movesAt(node);
    if (action.type === "opponent" && phase === "opponent") {
        const move = pick(session, choices, random);
        return move ? advance(session, move, now, random) : finish(session, false, now);
    }
    if (phase !== "user") return session;
    const accepted = permitted(session, choices);
    if (action.type === "hint") {
        if (line.assisted || accepted.length === 0) return session;
        return {
            ...session,
            line: {
                ...line,
                assisted: true,
                hints: line.hints + 1,
                hint: accepted.map((move) => move.node.san).join(", "),
            },
        };
    }
    if (action.type === "skip" && accepted[0]) {
        return advance(
            {
                ...session,
                line: { ...line, skipped: line.skipped + 1, answered: line.answered + 1 },
            },
            accepted[0],
            now,
            random,
        );
    }
    if (action.type !== "move") return session;
    const [position] = positionFromFen(node.fen);
    const played = position && parseSanOrUci(position, action.input);
    if (!played || !position.isLegal(played)) {
        return { ...session, line: { ...line, feedback: "illegal" } };
    }
    const uci = uciNormalize(position, played);
    const move = accepted.find((child) => child.uci === uci);
    if (move) {
        return advance(
            {
                ...session,
                line: {
                    ...line,
                    answered: line.answered + 1,
                    correct: line.correct + Number(!line.attempted && !line.assisted),
                    assistedCorrect: line.assistedCorrect + Number(line.assisted),
                },
            },
            move,
            now,
            random,
        );
    }
    if (choices.some((child) => child.uci === uci)) {
        return { ...session, line: { ...line, attempted: true, feedback: "alternative" } };
    }
    const key = [node.fen, ...line.moves.map((step) => step.uci)].join(" | ");
    const missed: Session = {
        ...session,
        line: {
            ...line,
            attempted: true,
            incorrect: line.incorrect + 1,
            feedback: "outside",
            misses: { ...line.misses, [key]: (line.misses[key] ?? 0) + 1 },
        },
    };
    if (session.preferences.mistake === "reveal")
        return transition(missed, { type: "hint" }, now, random);
    if (session.preferences.mistake === "restart") {
        const restarted = transition(missed, { type: "restart" }, now, random);
        return { ...restarted, line: { ...restarted.line, feedback: "outside" } };
    }
    return missed;
}

export const isPerfect = (line: LineResult) =>
    line.completed &&
    line.incorrect === 0 &&
    line.hints === 0 &&
    line.skipped === 0 &&
    line.restarts === 0 &&
    line.correct === line.answered;

export const accuracy = (correct: number, total: number) =>
    total ? Math.round((100 * correct) / total) : 0;
