import { useAtom } from "jotai";
import { atomWithStorage } from "jotai/utils";
import { createContext, useCallback, useEffect, useRef, useState } from "react";
import type { TreeNode } from "@/utils/treeReducer";
import {
    defaults,
    nodeAt,
    startSession,
    transition,
    type LineResult,
    type Preferences,
    type Session,
} from "./session";

export const TrainFromHereContext = createContext<((path: number[]) => void) | null>(null);

const preferencesAtom = atomWithStorage<Preferences>(
    "chessora-line-training-preferences",
    defaults,
);
const historyAtom = atomWithStorage<{ repertoire: string; startKey: string; result: LineResult }[]>(
    "chessora-line-training-history",
    [],
);

export function useLineTraining(
    root: TreeNode,
    repertoire: string,
    inPractice: boolean,
    defaultColor: Preferences["color"],
) {
    const [mode, setMode] = useState<"position" | "line">("position");
    const [preferences, setPreferences] = useAtom(preferencesAtom);
    const [history, setHistory] = useAtom(historyAtom);
    const [session, setSession] = useState<Session | null>(null);
    const [selectedPath, setSelectedPath] = useState<number[] | null>(null);
    const [scopeError, setScopeError] = useState<string>();
    const [error, setError] = useState<"empty" | "changed" | null>(null);
    const recorded = useRef(0);
    const latestSession = useRef<Session | null>(null);
    const activeSource = useRef<{ root: TreeNode; repertoire: string } | null>(null);
    const config = { ...defaults, ...preferences };
    const active = !!session && session.phase !== "ended";
    const sourceMatches =
        activeSource.current?.root === root && activeSource.current.repertoire === repertoire;

    const selectLine = useCallback(() => {
        setPreferences((prev) => ({
            ...defaults,
            ...prev,
            color: prev === defaults ? defaultColor : prev.color,
        }));
        setMode("line");
    }, [defaultColor, setPreferences]);

    function start(
        path: number[],
        scoped?: { node: TreeNode; key: string; color: Preferences["color"] },
    ) {
        const node = scoped?.node ?? nodeAt(root, path);
        const settings = scoped ? { ...config, color: scoped.color } : config;
        const startKey = JSON.stringify([scoped?.key ?? path, node?.fen, settings.color]);
        const last = history.findLast(
            (entry) =>
                entry.repertoire === repertoire &&
                entry.startKey === startKey &&
                entry.result.completed,
        );
        const next =
            node &&
            startSession(
                node,
                startKey,
                settings,
                last?.result.moves.map((move) => move.uci) ?? [],
                Date.now(),
                Math.random(),
            );
        setScopeError(undefined);
        setError(next ? null : "empty");
        if (next) {
            activeSource.current = { root, repertoire };
            recorded.current = 0;
            setSession(next);
        }
    }

    function send(action: Parameters<typeof transition>[1]) {
        const now = Date.now();
        const random = Math.random();
        const expected = session;
        setSession((previous) =>
            previous && previous === expected
                ? transition(previous, action, now, random)
                : previous,
        );
    }

    useEffect(() => {
        if (!session || session.phase !== "opponent" || !inPractice || !sourceMatches) return;
        const timer = window.setTimeout(() => {
            const now = Date.now();
            const random = Math.random();
            setSession((previous) =>
                previous === session
                    ? transition(session, { type: "opponent" }, now, random)
                    : previous,
            );
        }, session.preferences.delay);
        return () => window.clearTimeout(timer);
    }, [session, inPractice, sourceMatches]);

    useEffect(() => {
        latestSession.current = session;
        if (!session || session.results.length <= recorded.current) return;
        const additions = session.results.slice(recorded.current);
        recorded.current = session.results.length;
        const origin = activeSource.current?.repertoire ?? repertoire;
        setHistory((previous) =>
            [
                ...previous,
                ...additions.map((result) => ({
                    repertoire: origin,
                    startKey: session.startKey,
                    result,
                })),
            ].slice(-500),
        );
    }, [session, repertoire, setHistory]);

    useEffect(
        () => () => {
            const latest = latestSession.current;
            const origin = activeSource.current?.repertoire;
            if (!latest || !origin || latest.phase === "ended" || latest.phase === "line") return;
            const result = transition(latest, { type: "end" }, Date.now(), 0).results.at(-1);
            if (result) {
                setHistory((previous) =>
                    [...previous, { repertoire: origin, startKey: latest.startKey, result }].slice(
                        -500,
                    ),
                );
            }
        },
        [setHistory],
    );

    useEffect(() => {
        if (session && !sourceMatches) setError("changed");
        if (!active || (inPractice && sourceMatches)) return;
        const now = Date.now();
        setSession((previous) =>
            previous === session ? transition(session!, { type: "changed" }, now, 0) : previous,
        );
    }, [active, inPractice, session, sourceMatches]);

    return {
        mode,
        setMode,
        selectLine,
        selectedPath,
        setSelectedPath,
        config,
        setPreferences,
        session,
        active: active && inPractice && sourceMatches,
        error,
        sourceMatches,
        scopeError,
        setScopeError,
        start,
        send,
        newSession: () => {
            setSession(null);
            setError(null);
        },
    };
}

export type Training = ReturnType<typeof useLineTraining>;
