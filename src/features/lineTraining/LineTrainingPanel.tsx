import { Alert, Button, Checkbox, Group, Select, Stack, Text, TextInput } from "@mantine/core";
import { useState } from "react";
import { accuracy, currentNode, isPerfect, type LineResult, type Preferences } from "./session";
import type { Training } from "./useLineTraining";

export function variation(moves: LineResult["moves"]) {
  return moves
    .map(({ san, ply }, index) =>
      ply % 2 === 1 ? `${Math.ceil(ply / 2)}.${san}` : index === 0 ? `${ply / 2}...${san}` : san,
    )
    .join(" ");
}

function elapsed(ms: number) {
  const seconds = Math.round(ms / 1000);
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export default function LineTrainingPanel({
  training,
  position,
  canStart,
}: {
  training: Training;
  position: number[];
  canStart: boolean;
}) {
  const { config, setPreferences, session, send, selectedPath, error } = training;
  const [input, setInput] = useState("");
  const result = session?.results.at(-1);
  const phase = session?.phase;
  const editable = !session;
  const misses = new Map<string, number>();
  for (const result of session?.results ?? []) {
    for (const [key, count] of Object.entries(result.misses))
      misses.set(key, (misses.get(key) ?? 0) + count);
  }
  function change<K extends keyof Preferences>(key: K, value: Preferences[K]) {
    setPreferences((previous) => ({ ...previous, [key]: value }));
  }
  const feedback = {
    illegal: "That move is illegal in this position.",
    outside: "Legal move, outside the repertoire.",
    alternative:
      "That move is saved in the repertoire. This exercise calls for a different continuation.",
    reveal: "A repertoire response is shown below.",
    changed: "The repertoire changed. Start a new session.",
  };

  return (
    <Stack p="xs" gap="xs">
      {training.scopeError && <Alert color="orange">{training.scopeError}</Alert>}
      {error && (
        <Alert color="orange">
          {error === "empty"
            ? "This position has no playable saved continuations."
            : feedback.changed}
        </Alert>
      )}
      {editable && (
        <>
          <Select
            size="xs"
            label="Starting position"
            value={selectedPath ? "selected" : config.startFrom}
            allowDeselect={false}
            data={[
              { value: "current", label: "Current board position" },
              { value: "chapter", label: "Beginning of chapter" },
              ...(selectedPath ? [{ value: "selected", label: "Selected move in notation" }] : []),
            ]}
            onChange={(value) => {
              if (value === "current" || value === "chapter") {
                change("startFrom", value);
                training.setSelectedPath(null);
              }
            }}
          />
          <Select
            size="xs"
            label="Training colour"
            value={config.color}
            allowDeselect={false}
            data={[
              { value: "white", label: "White" },
              { value: "black", label: "Black" },
            ]}
            onChange={(value) => {
              if (value === "white" || value === "black") change("color", value);
            }}
          />
          <Select
            size="xs"
            label="Opponent move selection"
            value="equal"
            allowDeselect={false}
            data={[{ value: "equal", label: "Equal probability" }]}
          />
          <Select
            size="xs"
            label="Accepted repertoire responses"
            value={config.response}
            allowDeselect={false}
            data={[
              { value: "any", label: "Any repertoire move" },
              { value: "main", label: "Main line only" },
              { value: "assigned", label: "Assigned variation" },
            ]}
            onChange={(value) => {
              if (value === "any" || value === "main" || value === "assigned")
                change("response", value);
            }}
          />
          <Select
            size="xs"
            label="Mistake handling"
            value={config.mistake}
            allowDeselect={false}
            data={[
              { value: "retry", label: "Retry position" },
              { value: "reveal", label: "Reveal correct move" },
              { value: "restart", label: "Restart line" },
            ]}
            onChange={(value) => {
              if (value === "retry" || value === "reveal" || value === "restart")
                change("mistake", value);
            }}
          />
          <Select
            size="xs"
            label="Lines per session"
            value={String(config.count)}
            allowDeselect={false}
            data={[1, 5, 10, 20, 0].map((count) => ({
              value: String(count),
              label: count ? String(count) : "Unlimited",
            }))}
            onChange={(value) => {
              if (value !== null) change("count", Number(value));
            }}
          />
          <Select
            size="xs"
            label="Opponent move delay"
            value={String(config.delay)}
            allowDeselect={false}
            data={[
              { value: "0", label: "Instant" },
              { value: "250", label: "250 ms" },
              { value: "450", label: "450 ms" },
              { value: "750", label: "750 ms" },
              { value: "1500", label: "1.5 seconds" },
            ]}
            onChange={(value) => {
              if (value !== null) change("delay", Number(value));
            }}
          />
          <Checkbox
            size="xs"
            label="Hide future moves and answers"
            checked={config.hide}
            onChange={(event) => change("hide", event.currentTarget.checked)}
          />
          <Checkbox
            size="xs"
            label="Avoid recently completed lines"
            checked={config.avoidRecent}
            onChange={(event) => change("avoidRecent", event.currentTarget.checked)}
          />
          <Button
            size="xs"
            disabled={!canStart}
            onClick={() =>
              training.start(selectedPath ?? (config.startFrom === "chapter" ? [] : position))
            }
          >
            Start training
          </Button>
        </>
      )}
      {session && (
        <>
          {(phase === "user" || phase === "opponent" || phase === "paused") && (
            <>
              <Text size="sm" fw={600}>
                {phase === "paused"
                  ? "Paused"
                  : phase === "opponent"
                    ? "Opponent to move"
                    : "Your move"}
              </Text>
              {session.line.feedback && (
                <Text size="xs" c="orange">
                  {feedback[session.line.feedback]}
                </Text>
              )}
              {session.line.hint && <Text size="sm">Hint: {session.line.hint}</Text>}
              {!session.preferences.hide && (
                <Text size="xs">
                  Saved moves:{" "}
                  {currentNode(session)
                    .children.map((node) => node.san)
                    .join(", ")}
                </Text>
              )}
              {phase === "user" && (
                <form
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (input.trim()) {
                      send({ type: "move", input: input.trim() });
                      setInput("");
                    }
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
              <Group gap="xs">
                <Button
                  size="compact-xs"
                  variant="light"
                  onClick={() => send({ type: phase === "paused" ? "resume" : "pause" })}
                >
                  {phase === "paused" ? "Resume" : "Pause"}
                </Button>
                <Button size="compact-xs" variant="light" onClick={() => send({ type: "restart" })}>
                  Restart current line
                </Button>
                <Button
                  size="compact-xs"
                  variant="light"
                  disabled={phase !== "user"}
                  onClick={() => send({ type: "hint" })}
                >
                  Reveal hint
                </Button>
                <Button
                  size="compact-xs"
                  variant="light"
                  disabled={phase !== "user"}
                  onClick={() => send({ type: "skip" })}
                >
                  Skip position
                </Button>
                <Button
                  size="compact-xs"
                  variant="light"
                  color="red"
                  onClick={() => send({ type: "end" })}
                >
                  End session
                </Button>
              </Group>
            </>
          )}
          {(phase === "line" || phase === "ended") && result && (
            <>
              <Text size="sm" fw={600}>
                {result.completed ? "Line completed" : "Line abandoned"}
                {isPerfect(result) ? " · Perfect" : ""}
              </Text>
              <Text size="xs">{variation(result.moves) || "No moves played"}</Text>
              <Text size="xs">
                User moves: {result.answered - result.skipped} · First-attempt correct:{" "}
                {result.correct} · Incorrect: {result.incorrect} · Hints: {result.hints} ·
                Hint-assisted correct: {result.assistedCorrect} · Skipped: {result.skipped}
              </Text>
              <Text size="xs">
                Accuracy: {accuracy(result.correct, result.answered)}% · Time:{" "}
                {elapsed(result.elapsed)}
              </Text>
              <Group gap="xs">
                {phase === "line" && (
                  <Button size="compact-xs" onClick={() => send({ type: "next" })}>
                    Next line
                  </Button>
                )}
                {!isPerfect(result) && training.sourceMatches && (
                  <Button
                    size="compact-xs"
                    variant="light"
                    onClick={() => send({ type: "replay", result })}
                  >
                    Replay this line
                  </Button>
                )}
                {phase === "line" && (
                  <Button size="compact-xs" variant="light" onClick={() => send({ type: "end" })}>
                    End session
                  </Button>
                )}
              </Group>
            </>
          )}
          {phase === "ended" && (
            <>
              <Text size="sm" fw={600}>
                Session summary
              </Text>
              <Button size="compact-xs" variant="light" onClick={training.newSession}>
                New session
              </Button>
              <Text size="xs">
                Completed: {session.results.filter((line) => line.completed).length} · Perfect:{" "}
                {session.results.filter(isPerfect).length}
              </Text>
              <Text size="xs">
                First-attempt accuracy:{" "}
                {accuracy(
                  session.results.reduce((sum, line) => sum + line.correct, 0),
                  session.results.reduce((sum, line) => sum + line.answered, 0),
                )}
                % · Time: {elapsed(session.results.reduce((sum, line) => sum + line.elapsed, 0))}
              </Text>
              {misses.size > 0 && (
                <Text size="xs" fw={600}>
                  Most missed positions
                </Text>
              )}
              {[...misses.entries()]
                .sort((a, b) => b[1] - a[1])
                .slice(0, 5)
                .map(([key, count]) => (
                  <Text key={key} size="xs" style={{ overflowWrap: "anywhere" }}>
                    {count}× {key}
                  </Text>
                ))}
              {session.results.some((line) => !isPerfect(line)) && (
                <Text size="xs" fw={600}>
                  Variations to revisit
                </Text>
              )}
              {session.results
                .filter((line) => !isPerfect(line))
                .map((line, index) => (
                  <Group key={index} gap="xs">
                    <Text size="xs">{variation(line.moves) || "Starting position"}</Text>
                    {training.sourceMatches && (
                      <Button
                        size="compact-xs"
                        variant="light"
                        onClick={() => send({ type: "replay", result: line })}
                      >
                        Replay
                      </Button>
                    )}
                  </Group>
                ))}
            </>
          )}
        </>
      )}
    </Stack>
  );
}
