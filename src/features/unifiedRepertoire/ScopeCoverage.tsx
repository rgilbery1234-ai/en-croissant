import { Button, Stack, Text } from "@mantine/core";
import { useAtomValue } from "jotai";
import { useState } from "react";
import { coverageMinGamesAtom, referenceDbAtom } from "@/state/atoms";
import { searchPosition } from "@/utils/db";
import { coverageAt } from "./index";
import type { ScopeState } from "./useScope";

export default function ScopeCoverage({ selection, fen }: { selection: ScopeState; fen: string }) {
  const database = useAtomValue(referenceDbAtom);
  const minimum = useAtomValue(coverageMinGamesAtom);
  const [state, setState] = useState<{
    fen: string;
    result?: ReturnType<typeof coverageAt>;
    error?: string;
  }>();
  const [loading, setLoading] = useState(false);
  const result = state?.fen === fen ? state.result : undefined;

  async function calculate() {
    if (!database || !selection.index) return;
    setLoading(true);
    try {
      const [openings] = await searchPosition(
        { path: database, type: "exact", fen, color: selection.color, player: null, result: "any" },
        "unified-coverage",
      );
      setState({ fen, result: coverageAt(selection.index.positions, fen, openings, minimum) });
    } catch {
      setState({ fen, error: "Coverage is unavailable for this reference database." });
    } finally {
      setLoading(false);
    }
  }

  return (
    <Stack p="xs" gap="xs">
      <Text size="xs">Opponent coverage at the current board position</Text>
      {!database && <Text size="xs">Select a reference database to calculate coverage.</Text>}
      <Button
        size="xs"
        variant="light"
        loading={loading}
        disabled={!database || !selection.index}
        onClick={() => void calculate()}
      >
        Calculate scoped coverage
      </Button>
      {state?.fen === fen && state.error && (
        <Text size="xs" c="red">
          {state.error}
        </Text>
      )}
      {result && (
        <>
          <Text size="xs">
            Covered database games: {result.coveredGames.toLocaleString()} /{" "}
            {result.totalGames.toLocaleString()}
          </Text>
          <Text size="xs">Covered replies: {result.covered.join(", ") || "None"}</Text>
          <Text size="xs">
            Missing replies or saved response: {result.missing.join(", ") || "None"}
          </Text>
        </>
      )}
    </Stack>
  );
}
