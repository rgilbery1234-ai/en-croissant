export type CoverageEdge = { target: string; weight: number };
export type CoverageRule = {
    choose: boolean;
    edges: CoverageEdge[];
    missingWeight: number;
    missingGames: number;
};

const tolerance = 1e-12;

function predecessorsOf(graph: Map<string, CoverageRule>) {
    const predecessors = new Map<string, string[]>();
    for (const [key, rule] of graph) {
        for (const { target } of rule.edges) {
            const incoming = predecessors.get(target) ?? [];
            incoming.push(key);
            predecessors.set(target, incoming);
        }
    }
    return predecessors;
}

// A saved repetition can be fully covered. It only carries risk if the opponent can force an
// exit to a gap, or every choice we have leads to risk. Start at the real gaps and work backwards.
function positionsAtRisk(graph: Map<string, CoverageRule>, predecessors: Map<string, string[]>) {
    const queue = [...graph.keys()].filter((key) => graph.get(key)!.missingWeight > 0);
    const risk = new Set(queue);
    const safeReplies = new Map<string, number>();
    for (const key of queue) {
        for (const parent of predecessors.get(key) ?? []) {
            if (risk.has(parent)) continue;
            const rule = graph.get(parent)!;
            if (rule.choose) {
                const remaining = (safeReplies.get(parent) ?? rule.edges.length) - 1;
                safeReplies.set(parent, remaining);
                if (remaining > 0) continue;
            }
            risk.add(parent);
            queue.push(parent);
        }
    }
    return risk;
}

// Iterative Kosaraju traversal. Process the strongly connected components from sinks to sources.
function components(
    graph: Map<string, CoverageRule>,
    risk: Set<string>,
    predecessors: Map<string, string[]>,
) {
    const seen = new Set<string>();
    const finished: string[] = [];
    for (const key of risk) {
        if (seen.has(key)) continue;
        const stack = [{ key, finish: false }];
        while (stack.length) {
            const frame = stack.pop()!;
            if (frame.finish) {
                finished.push(frame.key);
            } else if (!seen.has(frame.key)) {
                seen.add(frame.key);
                stack.push({ key: frame.key, finish: true });
                for (const edge of graph.get(frame.key)!.edges) {
                    if (risk.has(edge.target)) stack.push({ key: edge.target, finish: false });
                }
            }
        }
    }

    const result: string[][] = [];
    seen.clear();
    for (const key of finished.reverse()) {
        if (seen.has(key)) continue;
        const group = [key];
        seen.add(key);
        for (const member of group) {
            for (const parent of predecessors.get(member) ?? []) {
                if (!risk.has(parent) || seen.has(parent)) continue;
                seen.add(parent);
                group.push(parent);
            }
        }
        result.push(group);
    }
    return result.reverse();
}

type Equation = { loss: number; exit: number; internal: Map<string, number> };

// For fixed repertoire choices, cyclic equations are linear. Eliminate only within the
// component and use the explicit exit mass to avoid subtracting near-one repeat probabilities.
function evaluateChoices(
    group: string[],
    graph: Map<string, CoverageRule>,
    choices: Map<string, CoverageEdge>,
    losses: Map<string, number>,
) {
    const members = new Set(group);
    const equations = new Map<string, Equation>();
    for (const key of group) {
        const rule = graph.get(key)!;
        const chosen = choices.get(key);
        const row: Equation = {
            loss: rule.missingWeight,
            exit: rule.missingWeight,
            internal: new Map(),
        };
        for (const { target, weight } of chosen ? [chosen] : rule.edges) {
            if (members.has(target)) {
                row.internal.set(target, (row.internal.get(target) ?? 0) + weight);
            } else {
                row.exit += weight;
                row.loss += weight * (losses.get(target) ?? 0);
            }
        }
        equations.set(key, row);
    }

    for (const [key, pivot] of equations) {
        pivot.internal.delete(key);
        const scale =
            pivot.exit + [...pivot.internal.values()].reduce((sum, weight) => sum + weight, 0);
        // Closed, fully covered repetitions were removed before constructing these equations.
        if (scale <= 0) throw new Error("The repertoire coverage cycle has no exit.");
        pivot.exit /= scale;
        pivot.loss /= scale;
        for (const [target, weight] of pivot.internal) pivot.internal.set(target, weight / scale);
        for (const [other, row] of equations) {
            if (other === key) continue;
            const weight = row.internal.get(key);
            if (!weight) continue;
            row.internal.delete(key);
            row.exit += weight * pivot.exit;
            row.loss += weight * pivot.loss;
            for (const [target, rate] of pivot.internal) {
                row.internal.set(target, (row.internal.get(target) ?? 0) + weight * rate);
            }
        }
    }
    for (const [key, row] of equations) losses.set(key, Math.max(0, Math.min(1, row.loss)));
}

/** Each position's best coverage is its probability of staying in the saved repertoire. */
export function solveCoverage(graph: Map<string, CoverageRule>) {
    const predecessors = predecessorsOf(graph);
    const risk = positionsAtRisk(graph, predecessors);
    const losses = new Map<string, number>();

    for (const group of components(graph, risk, predecessors)) {
        const [key] = group;
        const rule = graph.get(key)!;
        const loss = (key: string) => losses.get(key) ?? 0;
        if (group.length === 1 && rule.edges.every((edge) => edge.target !== key)) {
            const after =
                rule.choose && rule.edges.length
                    ? Math.min(...rule.edges.map((edge) => loss(edge.target)))
                    : rule.edges.reduce((sum, edge) => sum + edge.weight * loss(edge.target), 0);
            losses.set(key, Math.min(1, rule.missingWeight + after));
            continue;
        }

        const choices = new Map<string, CoverageEdge>();
        for (const member of group) {
            const choice = graph.get(member)!;
            if (choice.choose && choice.edges.length) choices.set(member, choice.edges[0]);
        }
        // Outside the safe set every fixed policy can eventually exit. A strict improvement at
        // one of our turns reduces gap probability, and there are finitely many saved choices.
        let improved: boolean;
        do {
            evaluateChoices(group, graph, choices, losses);
            improved = false;
            for (const [member, chosen] of choices) {
                let best = chosen;
                for (const edge of graph.get(member)!.edges) {
                    if (loss(edge.target) + tolerance < loss(best.target)) best = edge;
                }
                if (best !== chosen) {
                    choices.set(member, best);
                    improved = true;
                }
            }
        } while (improved);
    }

    const coverage = new Map([...graph.keys()].map((key) => [key, 1 - (losses.get(key) ?? 0)]));
    // Keep opponent choices and our equally best replies for the gap shortcuts.
    const relevant = new Map<string, CoverageRule>();
    for (const [key, rule] of graph) {
        const edges = rule.choose
            ? rule.edges.filter(
                  (edge) => (losses.get(edge.target) ?? 0) <= (losses.get(key) ?? 0) + tolerance,
              )
            : rule.edges;
        relevant.set(key, { ...rule, edges });
    }
    return { coverage, relevant };
}

export function coverageGaps(graph: Map<string, CoverageRule>, start: string) {
    const predecessors = predecessorsOf(graph);
    const nearest = new Map<string, string[]>();
    const queue: { key: string; gap: string }[] = [];
    for (const gap of [...graph.keys()].sort()) {
        if (!graph.get(gap)!.missingGames) continue;
        nearest.set(gap, [gap]);
        queue.push({ key: gap, gap });
    }
    // Two closest distinct gaps suffice: Next Gap skips the board position we're already on.
    for (const { key, gap } of queue) {
        for (const parent of predecessors.get(key) ?? []) {
            const gaps = nearest.get(parent) ?? [];
            if (gaps.length >= 2 || gaps.includes(gap)) continue;
            gaps.push(gap);
            nearest.set(parent, gaps);
            queue.push({ key: parent, gap });
        }
    }

    let biggest: string | undefined;
    let mostMissing = 0;
    const reachable = new Set([start]);
    // Insertion order makes this a breadth-first walk, breaking equal counts by distance.
    for (const key of reachable) {
        const rule = graph.get(key);
        if (!rule) continue;
        if (rule.missingGames > mostMissing) {
            mostMissing = rule.missingGames;
            biggest = key;
        }
        for (const edge of rule.edges) reachable.add(edge.target);
    }
    return { nearest, biggest };
}
