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
    type Run,
    status,
} from "./lines";
import { deckKey, loadDeck, saveReview, type Review } from "./storage";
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

type Session = {
    run: Run;
    remaining: Line[];
    total: number;
    number: number;
    correct: number;
    incorrect: number;
    streak: number;
    pending?: Review;
    error?: string;
};

export type LineTraining = ReturnType<typeof useLineTraining>;
export type LineBoard = NonNullable<LineTraining["board"]>;

export function useLineTraining(enabled: boolean, file: string, chapter: number) {
    const store = useContext(TreeStateContext)!;
    const [settings, setSettings] = useAtom(linePreferences);
    const repertoire = useStore(store, (s) => (enabled ? indexRepertoire(s.root) : null));
    const side = useStore(store, (s) => s.headers.orientation ?? "white");
    const scope = deckKey(file, chapter, side);
    const [currentStart, setCurrentStart] = useState<{ scope: string; path: number[] }>();
    const anchor = useStore(store, (s) =>
        !enabled
            ? beginning
            : settings.start === "current"
              ? currentStart?.scope === scope
                  ? currentStart.path
                  : s.position
              : settings.start === "marked"
                ? (s.headers.start ?? beginning)
                : beginning,
    );
    const marked = useStore(store, (s) => Boolean(s.headers.start?.length));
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
        setScopes((previous) => {
            const next = { ...previous };
            if (moves.length) next[scope] = moves;
            else delete next[scope];
            return next;
        });
        if (navigate) store.getState().goToMove(path);
        selectStartingPoint("beginning");
        showViewer(false);
    }
    const rawLines = useMemo(
        () => (catalog ? collectLines(catalog, side, anchor, "practice", selectedBranch) : []),
        [catalog, side, anchor, selectedBranch],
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
    const [now, setNow] = useState(Date.now);
    const stats = useMemo(() => {
        const result = lineStats(activeLines, deck ?? empty, now);
        for (const { alternatives } of groups)
            for (const line of alternatives) {
                const history = deck?.get(line.id);
                result.correct += history?.correct ?? 0;
                result.incorrect += history?.incorrect ?? 0;
            }
        return result;
    }, [activeLines, deck, groups, now]);
    const [session, setSession] = useState<Session>();
    const live = useRef<Session | undefined>(undefined);

    // A captured move callback or timer from a previous prompt must be a no-op.
    function update(next?: Session) {
        live.current = next;
        setSession(next);
    }
    useLayoutEffect(() => {
        setSession(undefined);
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
        loadDeck(scope).then(
            (cards) => {
                if (!cancelled) {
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
    }, [scope, enabled]);

    function pick(pool: Line[]) {
        const line = chooseLine(pool, side, settings.method, deck ?? empty, weights);
        return { run: begin(line, side), remaining: pool.filter((l) => l !== line) };
    }
    function start(all: boolean, individual?: Line, branch?: { lines: Line[]; dueOnly: boolean }) {
        if (!enabled || !deck || live.current) return;
        const pool = branch
            ? groupLineSchedules(branch.lines, deck, merge, (l) => l.transpositionKey)
                  .map((group) => group.line)
                  .filter((l) => !branch.dueOnly || status(deck.get(l.id)) === "Due")
            : individual
              ? [individual]
              : activeLines.filter((l) => all || status(deck.get(l.id)) !== "Practiced");
        if (!pool.length) return;
        setBranchPool(branch?.lines);
        showViewer(false);
        selectStats(true);
        update({
            ...pick(pool),
            total: Math.min(pool.length, settings.limit || pool.length),
            number: 1,
            correct: 0,
            incorrect: 0,
            streak: 0,
        });
    }
    function advance(current: Session) {
        if (current.number >= current.total || !current.remaining.length) {
            update();
            setBranchPool(undefined);
        } else update({ ...current, ...pick(current.remaining), number: current.number + 1 });
    }
    async function persist(current: Session, result: Review) {
        const pending = { ...current, pending: result, error: undefined };
        update(pending);
        try {
            await saveReview(scope, result);
        } catch (cause) {
            if (live.current === pending) update({ ...pending, error: String(cause) });
            return;
        }
        if (live.current !== pending) return;
        setLoaded((old) =>
            old?.scope === scope
                ? { scope, cards: new Map(old.cards).set(result.record.id, result.entry) }
                : old,
        );
        setNow(Date.now());
        const { lastFailed } = result.entry;
        const saved = {
            ...current,
            pending: undefined,
            error: undefined,
            correct: current.correct + Number(!lastFailed),
            incorrect: current.incorrect + Number(lastFailed),
            streak: lastFailed ? 0 : current.streak + 1,
        };
        if (current.run.phase === "failed") update(saved);
        else advance(saved);
    }
    function rate(grade: Grade) {
        if (!session || session !== live.current || session.pending || session.run.phase !== "rate")
            return;
        void persist(session, review(session.run, grade, deck?.get(session.run.line.id)));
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
        const previous = deck?.get(session.run.line.id);
        const run = nextMove(session.run, side, settings.policy, previous, played);
        if (run === session.run) return;
        if (run.ply !== session.run.ply) {
            const san = run.line.nodes[run.ply].san!;
            playSound(san.includes("x"), san.includes("+"));
        }
        const next = { ...session, run };
        if (run.phase === "failed") void persist(next, review(run, 1, previous));
        else update(next);
    }

    const opponentMove = useEffectEvent((scheduled: Session) => {
        if (scheduled === live.current) play();
    });
    useEffect(() => {
        if (session?.run.phase !== "opponent") return;
        const timer = setTimeout(() => opponentMove(session), settings.delay);
        return () => clearTimeout(timer);
    }, [session, settings.delay]);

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
    const board = run
        ? {
              node: run.ply === run.line.start ? run.line.anchor : run.line.nodes[run.ply],
              unlocked: run.phase === "user",
              play,
          }
        : null;
    return {
        settings,
        setSettings,
        marked,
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
        board,
        viewer,
        showViewer,
        lineStatsSelected,
        selectStats,
        start,
        hint,
        rate,
        stop: () => {
            update();
            setBranchPool(undefined);
        },
        retrySave: () => session?.pending && void persist(session, session.pending),
        retry: () => {
            if (session && session === live.current && !session.pending) {
                update({
                    ...session,
                    run: begin(session.run.line, side),
                });
            }
        },
        next: () => {
            if (session && session === live.current && !session.pending) advance(session);
        },
        study: (line: Line) => {
            showViewer(false);
            store.getState().goToMove(line.path);
        },
    };
}
