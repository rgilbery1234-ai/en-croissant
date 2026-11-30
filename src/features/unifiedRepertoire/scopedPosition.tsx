import { Alert, Button, Group, Stack, Text, TextInput } from "@mantine/core";
import { useAtom } from "jotai";
import { atomWithStorage } from "jotai/utils";
import { useEffect, useState } from "react";
import { createEmptyCard, fsrs, type Card, type Grade } from "ts-fsrs";
import { uciNormalize } from "@/utils/chess";
import { parseSanOrUci, positionFromFen } from "@/utils/chessops";
import type { Position } from "./index";
import type { ScopeState } from "./useScope";

const cardsAtom = atomWithStorage<Record<string, Card>>("chessora-scoped-position-cards", {});
const scheduler = fsrs();

export function useScopedPosition(selection: ScopeState, enabled: boolean) {
  const [saved, setSaved] = useAtom(cardsAtom);
  const [state, set] = useState<{
    key: string;
    position: Position;
    feedback?: "illegal" | "incorrect" | "correct";
  }>();
  const keyFor = (key: string) => JSON.stringify([selection.path, selection.color, key]);
  const pool = [...(selection.index?.positions.entries() ?? [])].filter(
    ([, position]) => position.turn === selection.color && position.moves.size,
  );
  const due = pool.filter(
    ([key]) => !saved[keyFor(key)] || new Date(saved[keyFor(key)].due).getTime() <= Date.now(),
  );

  useEffect(() => {
    if (!enabled || !selection.other) set(undefined);
  }, [enabled, selection.other, selection.path]);

  function next() {
    const entry = due.find(([key]) => keyFor(key) !== state?.key) ?? due[0];
    set(entry ? { key: keyFor(entry[0]), position: entry[1] } : undefined);
  }

  function rate(grade: Grade) {
    if (!state) return;
    const now = new Date();
    const key = state.key;
    setSaved((previous) => {
      const oldCard = previous[key];
      const card = oldCard
        ? {
            ...oldCard,
            due: new Date(oldCard.due),
            last_review: oldCard.last_review ? new Date(oldCard.last_review) : undefined,
          }
        : createEmptyCard(now);
      return { ...previous, [key]: scheduler.repeat(card, now)[grade].card };
    });
    set(undefined);
  }

  function submit(input: string) {
    if (!state || state.feedback === "correct" || state.feedback === "incorrect") return;
    const [position] = positionFromFen(state.position.fen);
    const move = position && parseSanOrUci(position, input);
    const feedback =
      !move || !position.isLegal(move)
        ? "illegal"
        : state.position.moves.has(uciNormalize(position, move))
          ? "correct"
          : "incorrect";
    set({ ...state, feedback });
  }

  return {
    state: enabled ? state : undefined,
    due: due.length,
    total: pool.length,
    next,
    submit,
    rate,
    end: () => set(undefined),
  };
}

export type ScopedPosition = ReturnType<typeof useScopedPosition>;

export function ScopedPositionControls({ trainer }: { trainer: ScopedPosition }) {
  const [input, setInput] = useState("");
  const state = trainer.state;
  return (
    <Stack p="xs" gap="xs">
      <Text size="sm">
        {trainer.due} due / {trainer.total} unique training positions
      </Text>
      {!state && (
        <Button size="xs" disabled={!trainer.due} onClick={trainer.next}>
          Review next position
        </Button>
      )}
      {state && (
        <>
          <Text size="xs">Source chapter {state.position.sources[0].chapter + 1}</Text>
          {state.feedback === "illegal" && (
            <Alert color="orange">That move is illegal in this position.</Alert>
          )}
          {state.feedback === "incorrect" && (
            <Alert color="orange">
              Saved responses:{" "}
              {[...state.position.moves.values()].map((move) => move.san).join(", ")}
            </Alert>
          )}
          {state.feedback === "correct" && <Text size="sm">Correct!</Text>}
          {state.feedback === "correct" || state.feedback === "incorrect" ? (
            <Group gap="xs">
              {(state.feedback === "correct" ? ([1, 2, 3, 4] as const) : ([1] as const)).map(
                (grade) => (
                  <Button key={grade} size="compact-xs" onClick={() => trainer.rate(grade)}>
                    {["", "Again", "Hard", "Good", "Easy"][grade]}
                  </Button>
                ),
              )}
            </Group>
          ) : (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                trainer.submit(input.trim());
                setInput("");
              }}
            >
              <TextInput
                size="xs"
                label="Enter move (SAN or UCI)"
                value={input}
                onChange={(event) => setInput(event.currentTarget.value)}
              />
            </form>
          )}
          <Button size="compact-xs" variant="subtle" onClick={trainer.end}>
            End review
          </Button>
        </>
      )}
    </Stack>
  );
}
