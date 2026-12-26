import { type Color, makeUci } from "chessops";
import { type Card, createEmptyCard, fsrs, type Grade, type RecordLog } from "ts-fsrs";
import { indexRepertoire } from "@/utils/repertoireIndex";
import type { TreeNode } from "@/utils/treeReducer";
import { transposedLineKey } from "./transpositions";

export type Settings = {
    start: "beginning" | "marked" | "current";
    method: "uniform" | "database" | "adaptive" | "sequential";
    policy: "strict" | "learning";
    limit: number;
    delay: number;
    mergeTransposed?: boolean;
};

export const defaults: Settings = {
    start: "beginning",
    method: "uniform",
    policy: "strict",
    limit: 0,
    delay: 500,
    mergeTransposed: true,
};

export type Line = {
    id: string;
    path: number[];
    nodes: TreeNode[];
    anchor: TreeNode;
    start: number;
    transpositionKey?: string;
};

export function lineId(rootKey: string | undefined, start: number, moves: string) {
    return JSON.stringify([rootKey, start, moves]);
}

export const sideToMove = (node: TreeNode): Color =>
    node.fen.split(" ", 2)[1] === "b" ? "black" : "white";

export function lineText(line: Line, end = line.path.length, from = 0) {
    const fen = line.nodes[from].fen.split(" ");
    const first = Number(fen[5] || 1) * 2 + Number(fen[1] === "b");
    return line.nodes
        .slice(from + 1, end + 1)
        .map(({ san }, i) => {
            const ply = first + i;
            const prefix =
                ply % 2 === 0 ? `${ply / 2}.` : i === 0 ? `${Math.floor(ply / 2)}...` : "";
            return prefix + san;
        })
        .join(" ");
}

// Build once per chapter. Navigation to a new anchor only looks up its occurrences.
// Index references to nodes, never copy an annotated tree into a training deck.
export function lineCatalog(root: TreeNode, index = indexRepertoire(root)) {
    const { keysByFen, responses } = index;
    const occurrences = new Map<string, number[][]>();
    for (const { key, path } of responses) {
        const paths = occurrences.get(key) ?? [];
        paths.push(path);
        occurrences.set(key, paths);
    }
    return { root, keysByFen, occurrences, index };
}

export function traceLinePath(root: TreeNode, path: number[]) {
    const nodes = [root];
    for (const index of path) {
        const child = nodes[nodes.length - 1].children[index];
        if (!child?.move || !child.san) return [];
        nodes.push(child);
    }
    return nodes;
}

export function collectLines(
    catalog: ReturnType<typeof lineCatalog>,
    side: Color,
    anchor: number[],
    mode: "practice" | "viewer" = "practice",
    branch?: number[],
) {
    const { root, keysByFen, occurrences } = catalog;
    const selected = traceLinePath(root, anchor).at(-1);
    const key = selected && keysByFen.get(selected.fen);
    if (!key || !selected) return [];
    const starts = [anchor];
    // Only consult transpositions at the starting position. Never splice paths mid-line
    // or go backwards into the same repetition to manufacture a continuation.
    if (anchor.length) {
        for (const path of occurrences.get(key) ?? []) {
            if (path.slice(0, anchor.length).every((n, i) => n === anchor[i])) continue;
            starts.push(path);
        }
    }
    const sharesPrefix = (a: number[], b: number[]) =>
        a.length >= b.length && b.every((n, i) => n === a[i]);
    const lines = new Map<string, Line>();
    // Two source paths can give different first answers to the exact same visible
    // prompt. Prefer the selected occurrence, then the first compatible saved one.
    const answers = new Map<string, string>();
    for (const start of starts) {
        if (branch && !sharesPrefix(start, branch) && !sharesPrefix(branch, start)) continue;
        const nodes = traceLinePath(root, start);
        const path = start.slice();
        function walk(answered: boolean, prefix: string) {
            const node = nodes[nodes.length - 1];
            if (!node.children.length) {
                if (!answered) return;
                const moves = nodes
                    .slice(1)
                    .map((n) => makeUci(n.move!))
                    .join(" ");
                const id = lineId(keysByFen.get(root.fen), start.length, moves);
                if (!lines.has(id))
                    lines.set(id, {
                        id,
                        nodes: nodes.slice(),
                        anchor: selected!,
                        path: path.slice(),
                        start: start.length,
                        transpositionKey: transposedLineKey(
                            nodes,
                            start.length,
                            side,
                            catalog.index,
                        ),
                    });
                return;
            }
            const own = sideToMove(node) === side;
            const forced = branch?.[path.length];
            const firstOnly = forced === undefined && own && mode === "practice";
            const from = forced ?? 0;
            const end = forced === undefined ? (firstOnly ? 1 : node.children.length) : from + 1;
            for (let i = from; i < end; i++) {
                const child = node.children[i];
                if (!child?.move || !child.san || !keysByFen.get(child.fen)) continue;
                if (firstOnly && starts.length > 1) {
                    const expected = answers.get(prefix);
                    if (expected && expected !== child.san) continue;
                    answers.set(prefix, child.san);
                }
                path.push(i);
                nodes.push(child);
                walk(answered || own, starts.length > 1 ? prefix + " " + child.san : "");
                nodes.pop();
                path.pop();
            }
        }
        walk(false, "");
    }
    return Array.from(lines.values());
}

export type LineCard = { card: Card; correct: number; incorrect: number; lastFailed: boolean };
export type Deck = Map<string, LineCard>;
export type Weights = Map<string, Map<string, number>>;
export function status(entry?: LineCard, now = Date.now()) {
    return !entry ? "Unseen" : +entry.card.due <= now ? "Due" : "Practiced";
}

export function lineStats(lines: Line[], deck: Deck, now: number) {
    const stats = { Due: 0, Unseen: 0, Practiced: 0, correct: 0, incorrect: 0 };
    for (const line of lines) {
        const entry = deck.get(line.id);
        stats[status(entry, now)]++;
        stats.correct += entry?.correct ?? 0;
        stats.incorrect += entry?.incorrect ?? 0;
    }
    return stats;
}

// Choose a branch, not a leaf weighted by how many descendants happen to be saved.
export function chooseLine(
    lines: Line[],
    side: Color,
    method: Settings["method"],
    deck: Deck,
    weights: Weights,
    random = Math.random,
    now = Date.now(),
): Line {
    if (method === "sequential") return lines[0];
    if (method === "adaptive") {
        const priority = (line: Line) => {
            const entry = deck.get(line.id);
            if (!entry) return 1;
            const overdue = now - +entry.card.due;
            return (
                (overdue >= 0 ? 3 + Math.min(1, overdue / 86400000) : 0) +
                (entry.lastFailed ? 2 : 0) +
                entry.incorrect / (1 + entry.correct + entry.incorrect)
            );
        };
        return lines.reduce((best, line) => (priority(line) > priority(best) ? line : best));
    }
    let choices = lines;
    for (let ply = 0; choices.length > 1; ply++) {
        const parent = choices[0].nodes[choices[0].start + ply];
        if (!parent) break;
        const groups = new Map<string, Line[]>();
        for (const line of choices) {
            const san = line.nodes[line.start + ply + 1]?.san ?? "";
            const group = groups.get(san) ?? [];
            group.push(line);
            groups.set(san, group);
        }
        if (groups.size === 1) continue;
        const frequencies =
            method === "database" && sideToMove(parent) !== side
                ? weights.get(parent.fen)
                : undefined;
        const branches = Array.from(groups, ([san, lines]) => ({
            lines,
            weight: frequencies?.get(san) ?? 0,
        }));
        const total = branches.reduce((sum, b) => sum + b.weight, 0);
        let roll = random() * (total || branches.length);
        choices = branches.find((b) => (roll -= total ? b.weight : 1) < 0)!.lines;
    }
    return choices[0];
}

export type Mistake = { ply: number; expected: string; played: string };
export type Run = {
    line: Line;
    ply: number;
    phase: "user" | "opponent" | "rate" | "failed";
    mistakes: Mistake[];
    hint?: string;
    feedback?: Mistake;
    assisted: boolean;
    since: number;
    ratings?: RecordLog;
};

const scheduler = fsrs({ enable_fuzz: true });
export function begin(line: Line, side: Color, now = Date.now()): Run {
    return {
        line,
        ply: line.start,
        phase: sideToMove(line.nodes[line.start]) === side ? "user" : "opponent",
        mistakes: [],
        assisted: false,
        since: now,
    };
}

export function nextMove(
    run: Run,
    side: Color,
    policy: Settings["policy"],
    previous: LineCard | undefined,
    played?: string,
    now = new Date(),
): Run {
    if (run.phase !== (played === undefined ? "opponent" : "user")) return run;
    const node = run.line.nodes[run.ply + 1];
    const next: Run = { ...run, hint: undefined, feedback: undefined };
    if (played !== undefined && played !== node.san) {
        next.feedback = { ply: run.ply, expected: node.san!, played };
        next.mistakes = [...run.mistakes, next.feedback];
        if (policy === "learning") return next;
        next.phase = "failed";
    } else {
        next.ply++;
        if (next.ply < run.line.path.length) {
            next.phase = sideToMove(node) === side ? "user" : "opponent";
            return next;
        }
        next.phase = run.mistakes.length || run.assisted ? "failed" : "rate";
    }
    // Commit exactly the schedule shown to the user, including FSRS interval fuzz.
    next.ratings = scheduler.repeat(previous?.card ?? createEmptyCard(now), now);
    return next;
}

export function review(run: Run, grade: Grade, previous?: LineCard, scheduleId = run.line.id) {
    if (!run.ratings || (run.phase === "failed" && grade !== 1))
        throw new Error("Invalid line rating");
    const { card, log } = run.ratings[grade];
    const failed = grade === 1;
    const entry: LineCard = {
        card,
        lastFailed: failed,
        correct: (previous?.correct ?? 0) + Number(!failed),
        incorrect: (previous?.incorrect ?? 0) + Number(failed),
    };
    const record = {
        id: scheduleId,
        moves: lineText(run.line, undefined, run.line.start),
        log,
        nextDue: card.due,
        completed: run.ply === run.line.path.length,
        mistakes: run.mistakes,
        assisted: run.assisted,
        duration: +log.review - run.since,
    };
    return { entry, record };
}

// Review a failed move's correction, but never expose the rest of the saved line.
export function reviewEnd(run: Run) {
    if (run.phase === "rate") return run.ply;
    if (run.phase !== "failed") return undefined;
    return Math.min(run.line.path.length, run.ply + Number(run.feedback?.ply === run.ply));
}

export function savedLine(
    catalog: ReturnType<typeof lineCatalog>,
    side: Color,
    id: string,
): Line | undefined {
    const [rootKey, start, text] = JSON.parse(id) as [string, number, string];
    if (catalog.keysByFen.get(catalog.root.fen) !== rootKey || !text) return;
    const path: number[] = [];
    const nodes = [catalog.root];
    for (const move of text.split(" ")) {
        const parent = nodes.at(-1)!;
        const index = parent.children.findIndex((node) => node.move && makeUci(node.move) === move);
        if (index < 0) return;
        path.push(index);
        nodes.push(parent.children[index]);
    }
    if (
        !Number.isInteger(start) ||
        start < 0 ||
        start >= path.length ||
        nodes.at(-1)!.children.length
    )
        return;
    if (!nodes.slice(start, -1).some((node) => sideToMove(node) === side)) return;
    return {
        id,
        path,
        nodes,
        start,
        anchor: nodes[start],
        transpositionKey: transposedLineKey(nodes, start, side, catalog.index),
    };
}
