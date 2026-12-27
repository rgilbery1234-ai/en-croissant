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
    resolveLinePath,
    traceLinePath,
    trainingEndpointSignature,
    type Run,
    type Settings,
    status,
} from "./lines";
import { branchResetMatcher } from "./reset";
import {
    countResetLines,
    deckKey,
    loadLinePreferences,
    loadDeck,
    resetLineProgress,
    saveLinePreference,
    saveReview,
    type Review,
} from "./storage";
import { groupLineSchedules, sharedSchedules } from "./transpositions";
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

type Session = {
    run: Run;
    remaining: Line[];
    total: number;
    number: number;
    original: Line[];
    reviewed: string[];
    missed: string[];
    started: number;
    ended?: number;
    settings: Settings;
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
    const endpointSignature = useStore(store, (s) =>
        enabled ? trainingEndpointSignature(s.root) : "",
    );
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
        () =>
            repertoire ? lineCatalog(store.getState().root, repertoire, endpointSignature) : null,
        [store, repertoire, endpointSignature],
    );
    const [scopes, setScopes] = useAtom(lineScopes);
    const branch = scopes[scope];
    const [savedBranchPath, setSavedBranchPath] = useState<{ scope: string; path?: number[] }>();
    const branchRoot = useStore(store, (state) => (branch ? state.root : undefined));
    const preferredPath = savedBranchPath?.scope === scope ? savedBranchPath.path : undefined;
    const selectedBranch = useMemo(
        () =>
            branch && branchRoot ? resolveLinePath(branchRoot, branch, preferredPath) : undefined,
        [branch, branchRoot, preferredPath],
    );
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
    function saveBranch(moves: string[], path: number[]) {
        setSavedBranchPath({ scope, path });
        applyBranch(moves);
        void saveLinePreference({ id: scope, value: moves, branchPath: path }).catch(() => {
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
        if (
            moves.length !== (branch?.length ?? 0) ||
            path.some((step, i) => step !== selectedBranch?.[i])
        ) {
            setSummary(undefined);
        }
        saveBranch(moves, path);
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
    const [loaded, setLoaded] = useState<{ scope: string; cards: Deck }>();
    const deck = loaded?.scope === scope ? loaded.cards : undefined;
    const merge = settings.mergeTransposed !== false;
    const groups = useMemo(
        () => groupLineSchedules(rawLines, deck ?? empty, merge, (l) => l.transpositionKey),
        [rawLines, deck, merge],
    );
    const scheduleIds = useMemo(
        () => sharedSchedules(repertoireLines, rawLines, deck, merge),
        [rawLines, deck, merge, repertoireLines],
    );
    const progressDeck = useMemo(() => {
        if (!deck || !scheduleIds.size) return deck ?? empty;
        const progress = new Map(deck);
        for (const [id, source] of scheduleIds) progress.set(id, deck.get(source)!);
        return progress;
    }, [deck, scheduleIds]);
    const activeLines = useMemo(() => groups.map((group) => group.line), [groups]);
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
    const weights = useLineWeights(
        session?.original ?? activeLines,
        side,
        enabled && (session?.settings ?? settings).method === "database",
    );
    const [summary, setSummary] = useState<Session>();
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
        Promise.all([loadDeck(scope), loadLinePreferences(scope)]).then(
            ([cards, preferences]) => {
                if (!cancelled) {
                    if (preferences.settings) setStoredSettings(preferences.settings);
                    if (preferences.branch) {
                        setSavedBranchPath({ scope, path: preferences.branchPath });
                        const moves = preferences.branch;
                        setScopes((previous) => {
                            const updated = { ...previous };
                            if (moves.length) updated[scope] = moves;
                            else delete updated[scope];
                            return updated;
                        });
                    }
                    setLoaded({ scope, cards });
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
    const activeScope = useRef(scope);
    activeScope.current = enabled ? scope : "";

    function newSession(pool: Line[], total: number, config: Settings, ids = scheduleIds) {
        if (!pool.length || live.current || resetting.current) return;
        setError("");
        setSummary(undefined);
        showViewer(false);
        selectStats(true);
        update({
            ...pick(pool, config, ids),
            scheduleIds: ids,
            total,
            number: 1,
            original: pool,
            reviewed: [],
            missed: [],
            started: Date.now(),
            settings: config,
        });
    }
    function start(
        all: boolean,
        individual?: Line,
        branchRequest?: { lines: Line[]; dueOnly: boolean; path?: number[]; lineOnly?: boolean },
    ) {
        if (!enabled || !deck || live.current || resetting.current) return;
        if (settings.start === "marked" && !marked && !individual) return;
        const branchLines =
            branchRequest?.path && catalog && anchor.length && !branchRequest.lineOnly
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
        newSession(
            pool,
            all && !branchRequest?.dueOnly
                ? pool.length
                : Math.min(pool.length, settings.limit || pool.length),
            settings,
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
            reviewed: [...new Set([...current.reviewed, current.run.line.id])],
            missed: lastFailed
                ? [...new Set([...current.missed, current.run.line.id])]
                : current.missed,
        };
        const next = nextLine(
            recorded,
            new Map(progressDeck).set(current.run.line.id, result.entry),
        );
        update(pending);
        try {
            await saveReview(scope, result);
        } catch (cause) {
            if (live.current === pending) update({ ...pending, error: String(cause) });
            return;
        }
        setLoaded((old) =>
            old?.scope === scope
                ? { scope, cards: new Map(old.cards).set(result.record.id, result.entry) }
                : old,
        );
        if (live.current !== pending) return;
        setNow(Date.now());
        if (current.run.phase === "failed") update({ ...recorded, nextAfterFailure: next });
        else finish(recorded, next);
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
        if (live.current || resetting.current) return;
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
            if (live.current?.pending && !live.current.error) return;
            update();
            setViewedMove(undefined);
        },
        retrySave: () => {
            if (session?.pending && session.error && session === live.current)
                void persist(session, session.pending);
        },
        retry: () => {
            if (session && session === live.current && !session.pending) {
                update({
                    ...session,
                    run: begin(session.run.line, side),
                    nextAfterFailure: undefined,
                });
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
