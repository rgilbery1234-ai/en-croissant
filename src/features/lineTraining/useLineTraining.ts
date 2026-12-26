import { isNormal, makeSquare } from "chessops";
import { useAtom } from "jotai";
import { atomWithStorage } from "jotai/utils";
import {
    useContext,
    useEffect,
    useEffectEvent,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
} from "react";
import { useHotkeys } from "react-hotkeys-hook";
import type { Grade } from "ts-fsrs";
import { useStore } from "zustand";
import { TreeStateContext } from "@/components/common/TreeStateContext";
import { indexRepertoire } from "@/utils/repertoireIndex";
import { playSound } from "@/utils/sound";
import {
    begin,
    chooseLine,
    collectLines,
    type Deck,
    defaults,
    type Line,
    lineCatalog,
    lineStats,
    nextMove,
    review,
    reviewEnd,
    traceLinePath,
    type Run,
    savedLine,
    type Settings,
    status,
} from "./lines";
import { branchResetMatcher } from "./reset";
import {
    type Checkpoint,
    countResetLines,
    deckKey,
    loadCheckpoint,
    loadLinePreferences,
    loadDeck,
    resetLineProgress,
    saveCheckpoint,
    saveLinePreference,
    saveReview,
    type Review,
} from "./storage";
import { groupLineSchedules } from "./transpositions";
import { useLineWeights } from "./useLineWeights";

export const linePreferences = atomWithStorage("line-practice-settings-v1", defaults, undefined, {
    getOnInit: true,
});
const lineScopes = atomWithStorage<Record<string, string[]>>(
    "line-practice-scopes-v1",
    {},
    undefined,
    { getOnInit: true },
);
const beginning: number[] = [];
const empty: Deck = new Map();

function sharedSchedules(repertoire: Line[], pool: Line[], deck: Deck | undefined, merge: boolean) {
    if (!merge || !deck || repertoire === pool) return new Map<string, string>();
    const ids = new Map<string, string>();
    const candidates = [
        ...new Map([...repertoire, ...pool].map((line) => [line.id, line])).values(),
    ];
    for (const { line, alternatives } of groupLineSchedules(
        candidates,
        deck,
        true,
        (line) => line.transpositionKey,
    )) {
        if (!deck.has(line.id)) continue;
        for (const alternative of alternatives) ids.set(alternative.id, line.id);
    }
    return ids;
}

type Session = {
    run: Run;
    remaining: Line[];
    total: number;
    number: number;
    correct: number;
    incorrect: number;
    streak: number;
    original: Line[];
    reviewed: string[];
    missed: string[];
    started: number;
    ended?: number;
    settings: Settings;
    branch?: string[];
    anchorMoves: string[];
    scheduleId: string;
    scheduleIds: Map<string, string>;
    nextAfterFailure?: Session;
    pending?: Review;
    error?: string;
};

export type LineTraining = ReturnType<typeof useLineTraining>;
export type LineBoard = NonNullable<LineTraining["board"]>;

export function useLineTraining(enabled: boolean, file: string, chapter: number) {
    const store = useContext(TreeStateContext)!;
    const [settings, setStoredSettings] = useAtom(linePreferences);
    const repertoire = useStore(store, (s) => (enabled ? indexRepertoire(s.root) : null));
    const side = useStore(store, (s) => s.headers.orientation ?? "white");
    const scope = deckKey(file, chapter, side);
    const [currentStart, setCurrentStart] = useState<{ scope: string; path: number[] }>();
    const configuredMark = useStore(store, (s) => s.headers.start);
    const marked = useMemo(
        () =>
            Boolean(
                repertoire &&
                configuredMark?.length &&
                traceLinePath(store.getState().root, configuredMark).length,
            ),
        [repertoire, configuredMark, store],
    );
    const anchor = useStore(store, (s) =>
        !enabled
            ? beginning
            : settings.start === "current"
              ? currentStart?.scope === scope
                  ? currentStart.path
                  : s.position
              : settings.start === "marked" && marked
                ? (configuredMark ?? beginning)
                : beginning,
    );
    useLayoutEffect(() => {
        if (enabled && settings.start === "current" && currentStart?.scope !== scope) {
            setCurrentStart({ scope, path: store.getState().position });
        }
    }, [enabled, settings.start, currentStart, scope, store]);
    // Use the same invalidation as Classic. Engine scores and annotations cannot
    // interrupt a line or make the catalog rebuild on each input.
    const catalog = useMemo(
        () => (repertoire ? lineCatalog(store.getState().root, repertoire) : null),
        [store, repertoire],
    );
    const [scopes, setScopes] = useAtom(lineScopes);
    const branch = scopes[scope];
    const branchRoot = useStore(store, (state) => (branch ? state.root : undefined));
    const selectedBranch = useMemo(() => {
        if (!branch || !branchRoot) return undefined;
        let node = branchRoot;
        const path: number[] = [];
        for (const san of branch) {
            const index = node.children.findIndex((child) => child.san === san);
            if (index < 0) return undefined;
            path.push(index);
            node = node.children[index];
        }
        return path;
    }, [branch, branchRoot]);
    function setSettings(change: Settings | ((previous: Settings) => Settings)) {
        setStoredSettings((previous) => {
            const next = typeof change === "function" ? change(previous) : change;
            void saveLinePreference({ id: "settings", value: next }).catch(() => {
                setError("Could not save line options. Try again.");
            });
            return next;
        });
    }
    function applyBranch(moves: string[]) {
        setScopes((previous) => {
            const next = { ...previous };
            if (moves.length) next[scope] = moves;
            else delete next[scope];
            return next;
        });
    }
    function saveBranch(moves: string[]) {
        applyBranch(moves);
        void saveLinePreference({ id: scope, value: moves }).catch(() => {
            setError("Could not save the training scope. Try again.");
        });
    }
    function selectStartingPoint(start: typeof settings.start) {
        if (start === "current") setCurrentStart({ scope, path: store.getState().position });
        setSettings((previous) => ({ ...previous, start }));
    }
    function selectBranch(path: number[], navigate = true) {
        let node = store.getState().root;
        const moves: string[] = [];
        for (const index of path) {
            const child = node.children[index];
            if (!child?.san) return;
            moves.push(child.san);
            node = child;
        }
        saveBranch(moves);
        if (navigate) store.getState().goToMove(path);
        showViewer(false);
    }
    const rawLines = useMemo(
        () =>
            catalog && (settings.start !== "marked" || marked)
                ? collectLines(catalog, side, anchor, "practice", selectedBranch)
                : [],
        [catalog, side, anchor, selectedBranch, settings.start, marked],
    );
    const repertoireLines = useMemo(
        () =>
            settings.mergeTransposed !== false && selectedBranch && catalog
                ? collectLines(catalog, side, anchor)
                : rawLines,
        [settings.mergeTransposed, selectedBranch, catalog, side, anchor, rawLines],
    );
    const [branchPool, setBranchPool] = useState<Line[]>();
    const [loaded, setLoaded] = useState<{ scope: string; cards: Deck }>();
    const deck = loaded?.scope === scope ? loaded.cards : undefined;
    const merge = settings.mergeTransposed !== false;
    const activePool = branchPool ?? rawLines;
    const groups = useMemo(
        () => groupLineSchedules(activePool, deck ?? empty, merge, (l) => l.transpositionKey),
        [activePool, deck, merge],
    );
    const scheduleIds = useMemo(
        () => sharedSchedules(repertoireLines, activePool, deck, merge),
        [activePool, deck, merge, repertoireLines],
    );
    const progressDeck = useMemo(() => {
        if (!deck || !scheduleIds.size) return deck ?? empty;
        const progress = new Map(deck);
        for (const [id, source] of scheduleIds) progress.set(id, deck.get(source)!);
        return progress;
    }, [deck, scheduleIds]);
    const activeLines = useMemo(() => groups.map((group) => group.line), [groups]);
    const weights = useLineWeights(activeLines, side, enabled && settings.method === "database");
    const [viewer, showViewer] = useState(false);
    // Explanatory variations stay out of both automatic queues. Only enumerate
    // them when the user explicitly requests the read-only list.
    const listed = useMemo(
        () =>
            viewer && catalog ? collectLines(catalog, side, anchor, "viewer", selectedBranch) : [],
        [catalog, side, anchor, selectedBranch, viewer],
    );
    const [lineStatsSelected, selectStats] = useState(false);
    const [error, setError] = useState("");
    const resetting = useRef(false);
    const [now, setNow] = useState(Date.now);
    const stats = useMemo(() => {
        const result = lineStats(activeLines, progressDeck, now);
        for (const { alternatives } of groups)
            for (const line of alternatives) {
                const history = deck?.get(line.id);
                result.correct += history?.correct ?? 0;
                result.incorrect += history?.incorrect ?? 0;
            }
        return result;
    }, [activeLines, deck, groups, now, progressDeck]);
    const [session, setSession] = useState<Session>();
    const [summary, setSummary] = useState<Session>();
    const [saved, setSaved] = useState<{ scope: string; checkpoint?: Checkpoint }>();
    const checkpoint = saved?.scope === scope ? saved.checkpoint : undefined;
    const starting = useRef(false);
    const live = useRef<Session | undefined>(undefined);
    const [viewedMove, setViewedMove] = useState<{ run: Run; ply: number }>();

    // A captured move callback or timer from a previous prompt must be a no-op.
    function update(next?: Session) {
        live.current = next;
        setSession(next);
    }
    useLayoutEffect(() => {
        setSession(undefined);
        setSummary(undefined);
        setBranchPool(undefined);
        showViewer(false);
        return () => {
            live.current = undefined;
        };
    }, [scope, enabled, catalog]);
    useEffect(() => {
        if (!enabled) return;
        let cancelled = false;
        setLoaded(undefined);
        setError("");
        Promise.all([loadDeck(scope), loadCheckpoint(scope), loadLinePreferences(scope)]).then(
            ([cards, checkpoint, preferences]) => {
                if (!cancelled) {
                    if (preferences.settings) setStoredSettings(preferences.settings);
                    if (preferences.branch) {
                        const moves = preferences.branch;
                        setScopes((previous) => {
                            const updated = { ...previous };
                            if (moves.length) updated[scope] = moves;
                            else delete updated[scope];
                            return updated;
                        });
                    }
                    setLoaded({ scope, cards });
                    setSaved({ scope, checkpoint });
                    setNow(Date.now());
                }
            },
            () => {
                if (!cancelled) setError("Could not open line progress. Reopen Practice to retry.");
            },
        );
        const timer = setInterval(() => {
            if (!live.current) setNow(Date.now());
        }, 15000);
        return () => {
            cancelled = true;
            clearInterval(timer);
        };
    }, [scope, enabled, setStoredSettings, setScopes]);

    function pick(pool: Line[], config: Settings, ids = scheduleIds, cards = progressDeck) {
        const line = chooseLine(pool, side, config.method, cards, weights);
        return {
            run: begin(line, side),
            scheduleId: ids.get(line.id) ?? line.id,
            remaining: pool.filter((l) => l !== line),
        };
    }
    function freeze(current: Session | undefined): Checkpoint | null {
        if (!current) return null;
        return {
            version: 1,
            current: current.run.line.id,
            remaining: current.remaining.map((line) => line.id),
            original: current.original.map((line) => line.id),
            reviewed: current.reviewed,
            missed: current.missed,
            total: current.total,
            number: current.number,
            elapsed: Date.now() - current.started,
            settings: current.settings,
            anchor: current.anchorMoves,
            branch: current.branch,
        };
    }
    const activeScope = useRef(scope);
    activeScope.current = enabled ? scope : "";
    async function activate(next: Session, pool?: Line[]) {
        if (starting.current || live.current || resetting.current) return;
        starting.current = true;
        try {
            const snapshot = freeze(next)!;
            await saveCheckpoint(scope, snapshot);
            if (activeScope.current !== scope) return;
            setSaved({ scope, checkpoint: snapshot });
            setError("");
            setBranchPool(pool);
            setSummary(undefined);
            showViewer(false);
            selectStats(true);
            update(next);
        } catch {
            if (activeScope.current === scope) setError("Could not save the session. Try again.");
        } finally {
            starting.current = false;
        }
    }
    function newSession(
        pool: Line[],
        total: number,
        config: Settings,
        branchMoves = branch,
        startMoves?: string[],
        ids = scheduleIds,
    ) {
        if (!pool.length) return;
        void activate(
            {
                ...pick(pool, config, ids),
                scheduleIds: ids,
                total,
                number: 1,
                correct: 0,
                incorrect: 0,
                streak: 0,
                original: pool,
                reviewed: [],
                missed: [],
                started: Date.now(),
                settings: config,
                branch: branchMoves,
                anchorMoves:
                    startMoves ??
                    (catalog
                        ? traceLinePath(catalog.root, anchor)
                              .slice(1)
                              .map((node) => node.san!)
                        : []),
            },
            pool,
        );
    }
    function start(
        all: boolean,
        individual?: Line,
        branchRequest?: { lines: Line[]; dueOnly: boolean; path?: number[] },
    ) {
        if (!enabled || !deck || live.current || resetting.current) return;
        if (branchRequest && checkpoint) {
            setError(
                "Resume the saved session or start a new session before practising this branch.",
            );
            return;
        }
        if (settings.start === "marked" && !marked && !individual) return;
        const branchLines =
            branchRequest?.path && catalog && anchor.length
                ? collectLines(catalog, side, anchor, "practice", branchRequest.path)
                : branchRequest?.lines;
        const ids =
            branchLines && catalog
                ? sharedSchedules(collectLines(catalog, side, anchor), branchLines, deck, merge)
                : individual
                  ? new Map<string, string>()
                  : scheduleIds;
        const pool =
            branchRequest && branchLines
                ? groupLineSchedules(
                      branchLines,
                      progressDeck,
                      merge,
                      (line) => line.transpositionKey,
                  )
                      .map((group) => group.line)
                      .filter(
                          (line) =>
                              !branchRequest.dueOnly ||
                              status(deck.get(ids.get(line.id) ?? line.id)) === "Due",
                      )
                : individual
                  ? [individual]
                  : activeLines.filter(
                        (line) => all || status(progressDeck.get(line.id)) !== "Practiced",
                    );
        const branchMoves =
            branchRequest?.path && catalog
                ? traceLinePath(catalog.root, branchRequest.path)
                      .slice(1)
                      .map((node) => node.san!)
                : branch;
        newSession(
            pool,
            all && !branchRequest?.dueOnly
                ? pool.length
                : Math.min(pool.length, settings.limit || pool.length),
            settings,
            branchMoves,
            undefined,
            ids,
        );
    }
    function nextLine(current: Session, cards = progressDeck) {
        if (current.number >= current.total || !current.remaining.length) return undefined;
        return {
            ...current,
            ...pick(current.remaining, current.settings, current.scheduleIds, cards),
            number: current.number + 1,
        };
    }
    function finish(current: Session, next?: Session) {
        update(next);
        if (!next) {
            setBranchPool(undefined);
            setSummary({ ...current, ended: Date.now() });
        }
    }
    async function persist(current: Session, result: Review) {
        const pending = { ...current, pending: result, error: undefined };
        const { lastFailed } = result.entry;
        const recorded = {
            ...current,
            pending: undefined,
            error: undefined,
            correct: current.correct + Number(!lastFailed),
            incorrect: current.incorrect + Number(lastFailed),
            streak: lastFailed ? 0 : current.streak + 1,
            reviewed: [...new Set([...current.reviewed, current.run.line.id])],
            missed: lastFailed
                ? [...new Set([...current.missed, current.run.line.id])]
                : current.missed,
        };
        const next = nextLine(
            recorded,
            new Map(progressDeck).set(current.run.line.id, result.entry),
        );
        const snapshot = freeze(next);
        update(pending);
        try {
            await saveReview(scope, result, snapshot);
        } catch (cause) {
            if (live.current === pending) update({ ...pending, error: String(cause) });
            return;
        }
        setLoaded((old) =>
            old?.scope === scope
                ? { scope, cards: new Map(old.cards).set(result.record.id, result.entry) }
                : old,
        );
        if (activeScope.current === scope) setSaved({ scope, checkpoint: snapshot ?? undefined });
        if (live.current !== pending) return;
        setNow(Date.now());
        if (current.run.phase === "failed") update({ ...recorded, nextAfterFailure: next });
        else finish(recorded, next);
    }
    function resume() {
        if (!checkpoint || !catalog || !deck || live.current) return;
        const paths = new Map<string, Line>();
        try {
            if (checkpoint.version !== 1) throw new Error();
            for (const id of new Set([
                checkpoint.current,
                ...checkpoint.original,
                ...checkpoint.remaining,
            ])) {
                const found = savedLine(catalog, side, id);
                if (!found) throw new Error();
                paths.set(id, found);
            }
            function resolvePath(moves: string[]) {
                let node = catalog!.root;
                return moves.map((move) => {
                    const child = node.children.findIndex((entry) => entry.san === move);
                    if (child < 0) throw new Error();
                    node = node.children[child];
                    return child;
                });
            }
            resolvePath(checkpoint.branch ?? []);
            const startPath = resolvePath(checkpoint.anchor);
            if (
                checkpoint.settings.start === "marked" &&
                JSON.stringify(startPath) !== JSON.stringify(marked ? configuredMark : beginning)
            )
                throw new Error();
            saveBranch(checkpoint.branch ?? []);
            if (checkpoint.settings.start === "current")
                setCurrentStart({ scope, path: startPath });
            setSettings(checkpoint.settings);
            const line = paths.get(checkpoint.current)!;
            const original = checkpoint.original.map((id) => paths.get(id)!);
            const ids = sharedSchedules(
                collectLines(catalog, side, startPath),
                original,
                deck,
                checkpoint.settings.mergeTransposed !== false,
            );
            void activate(
                {
                    run: begin(line, side),
                    scheduleId: ids.get(line.id) ?? line.id,
                    scheduleIds: ids,
                    remaining: checkpoint.remaining.map((id) => paths.get(id)!),
                    original,
                    total: checkpoint.total,
                    number: checkpoint.number,
                    reviewed: checkpoint.reviewed,
                    missed: checkpoint.missed,
                    started: Date.now() - checkpoint.elapsed,
                    settings: checkpoint.settings,
                    branch: checkpoint.branch,
                    anchorMoves: checkpoint.anchor,
                    correct: 0,
                    incorrect: 0,
                    streak: 0,
                },
                original,
            );
        } catch {
            setError(
                "This saved session no longer matches the repertoire. Start a new session to continue.",
            );
        }
    }
    function repeat(missed: boolean) {
        if (!summary) return;
        const pool = missed
            ? summary.original.filter((line) => summary.missed.includes(line.id))
            : summary.original;
        newSession(
            pool,
            missed ? pool.length : summary.total,
            summary.settings,
            summary.branch,
            summary.anchorMoves,
            summary.scheduleIds,
        );
    }
    async function resetPreview(entire: boolean) {
        const branchScope = !entire && selectedBranch && catalog ? scope : undefined;
        const known =
            branchScope && catalog && selectedBranch
                ? collectLines(catalog, side, beginning, "viewer", selectedBranch)
                : [];
        const matchesId =
            branchScope && catalog && selectedBranch
                ? branchResetMatcher(
                      catalog,
                      selectedBranch,
                      side,
                      merge,
                      [...(deck?.keys() ?? []), ...rawLines.map((line) => line.id)],
                      known,
                  )
                : undefined;
        const matches = (_scope: string, id: string) => !matchesId || matchesId(id);
        return { count: await countResetLines(file, branchScope, matches), branchScope, matches };
    }
    async function changeProgress(edit: () => Promise<unknown>) {
        if (live.current || resetting.current || starting.current) return;
        resetting.current = true;
        try {
            await edit();
            const cards = await loadDeck(scope);
            if (activeScope.current === scope) {
                setLoaded({ scope, cards });
                setNow(Date.now());
            }
        } finally {
            resetting.current = false;
        }
    }
    function rate(grade: Grade) {
        if (!session || session !== live.current || session.pending || session.run.phase !== "rate")
            return;
        const id = session.scheduleId;
        void persist(session, review(session.run, grade, deck?.get(id), id));
    }
    useHotkeys(
        "1,2,3,4",
        (e) => {
            if (!e.repeat && /^[1-4]$/.test(e.key)) rate(Number(e.key) as Grade);
        },
        { enabled: session?.run.phase === "rate" },
        [session, deck],
    );

    function play(played?: string) {
        if (!session || session !== live.current) return;
        const previous = deck?.get(session.scheduleId);
        const run = nextMove(session.run, side, session.settings.policy, previous, played);
        if (run === session.run) return;
        if (run.ply !== session.run.ply) {
            const san = run.line.nodes[run.ply].san!;
            playSound(san.includes("x"), san.includes("+"));
        }
        const next = { ...session, run };
        if (run.phase === "failed")
            void persist(next, review(run, 1, previous, session.scheduleId));
        else update(next);
    }

    const opponentMove = useEffectEvent((scheduled: Session) => {
        if (scheduled === live.current) play();
    });
    useEffect(() => {
        if (session?.run.phase !== "opponent") return;
        const timer = setTimeout(() => opponentMove(session), session.settings.delay);
        return () => clearTimeout(timer);
    }, [session]);

    function hint(solution: boolean) {
        if (!session || live.current !== session || session.run.phase !== "user") return;
        const { run } = session;
        const next = run.line.nodes[run.ply + 1];
        const tip =
            !solution && next.move && isNormal(next.move)
                ? "Move from " + makeSquare(next.move.from)
                : "Play " + next.san;
        update({ ...session, run: { ...run, hint: tip, assisted: true } });
    }

    const run = session?.run;
    const end = run && reviewEnd(run);
    const reviewPly =
        run && end !== undefined
            ? viewedMove && viewedMove.run === run
                ? viewedMove.ply
                : run.ply
            : undefined;
    function navigateReview(target: number | "first" | "previous" | "next" | "last") {
        if (!run || end === undefined || !session || session !== live.current) return;
        setViewedMove((previous) => {
            const ply = previous?.run === run ? previous.ply : run.ply;
            const requested =
                typeof target === "number"
                    ? target
                    : target === "first"
                      ? run.line.start
                      : target === "last"
                        ? end
                        : ply + (target === "next" ? 1 : -1);
            return { run, ply: Math.max(run.line.start, Math.min(end, requested)) };
        });
    }
    const boardPly = reviewPly ?? run?.ply;
    const board = run
        ? {
              node: boardPly === run.line.start ? run.line.anchor : run.line.nodes[boardPly!],
              unlocked: run.phase === "user",
              play,
          }
        : null;
    return {
        settings,
        setSettings,
        marked,
        invalidMark: Boolean(configuredMark?.length && !marked),
        reviewEnd: end,
        reviewPly,
        navigateReview,
        scope,
        lines: activeLines,
        groups,
        anchor,
        selectedBranch,
        selectBranch,
        selectStartingPoint,
        listed,
        deck,
        stats,
        error,
        session,
        summary,
        checkpoint,
        resume,
        discardCheckpoint: async () => {
            if (live.current || starting.current) return;
            starting.current = true;
            try {
                await saveCheckpoint(scope, null);
                if (activeScope.current === scope) {
                    setSaved({ scope });
                    setError("");
                }
            } catch {
                setError("Could not remove the unfinished session. Try again.");
            } finally {
                starting.current = false;
            }
        },
        repeat,
        finishSummary: () => setSummary(undefined),
        resetPreview,
        reset: ({ count, branchScope, matches }: Awaited<ReturnType<typeof resetPreview>>) =>
            changeProgress(() => resetLineProgress(file, branchScope, matches, count)),
        board,
        viewer,
        showViewer,
        lineStatsSelected,
        selectStats,
        start,
        hint,
        rate,
        stop: () => {
            if (session?.pending && !session.error) return;
            if (session && !session.pending && session.run.phase !== "failed") {
                const snapshot = freeze(session)!;
                setSaved({ scope, checkpoint: snapshot });
                void saveCheckpoint(scope, snapshot).catch(() =>
                    setError("Could not update the saved session."),
                );
            }
            update();
            setBranchPool(undefined);
        },
        retrySave: () => session?.pending && void persist(session, session.pending),
        retry: () => {
            if (session && session === live.current && !session.pending) {
                const next = {
                    ...session,
                    run: begin(session.run.line, side),
                    nextAfterFailure: undefined,
                };
                const snapshot = freeze(next)!;
                void saveCheckpoint(scope, snapshot).then(
                    () => {
                        if (live.current === session) {
                            setSaved({ scope, checkpoint: snapshot });
                            update(next);
                        }
                    },
                    () => setError("Could not save the retry. Try again."),
                );
            }
        },
        next: () => {
            if (session && session === live.current && !session.pending)
                finish(session, session.nextAfterFailure);
        },
        study: (line: Line) => {
            showViewer(false);
            store.getState().goToMove(line.path);
        },
    };
}
