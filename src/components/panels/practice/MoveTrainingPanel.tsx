import { Alert, Button, Group, Paper, Stack, Text } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import equal from "fast-deep-equal";
import { useAtom, useAtomValue, useSetAtom, useStore as useAtomStore } from "jotai";
import { memoize } from "proxy-memoize";
import { useContext, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { useHotkeys } from "react-hotkeys-hook";
import { useTranslation } from "react-i18next";
import { createEmptyCard, type Grade } from "ts-fsrs";
import { useStore } from "zustand";
import { TreeStateContext } from "@/components/common/TreeStateContext";
import { schedulePracticeReview } from "@/components/files/opening";
import {
  deckAtomFamily,
  moveTrainingDeckFamily,
  moveTrainingDisplayFamily,
  moveTrainingPromptFamily,
  moveTrainingRequestFamily,
  practiceAutoDifficultyAtom,
  practiceStateFamily,
} from "@/state/atoms";
import {
  buildMoveTrainingCatalog,
  migrateLegacyCards,
  type MoveTrainingCatalog,
  type MoveTrainingMode,
  type MoveTrainingScope,
  nextSavedContinuation,
  playedTrainingMove,
  requestedAlternative,
  reviewQueue,
  type TrainingMove,
  type TrainingPrompt,
  type TrainingRequest,
} from "@/utils/moveTraining";
import { exactNodeAtPath } from "@/utils/repertoireMoveRoles";
import { playSound } from "@/utils/sound";
import type { TreeNode } from "@/utils/treeReducer";
import QualityRatingPanel from "./QualityRatingPanel";

const rootPath: number[] = [];
const unreviewed = createEmptyCard(new Date(0));

type Session = {
  catalog: MoveTrainingCatalog;
  scope: MoveTrainingScope;
  remaining: TrainingMove[];
};

type Feedback = ReturnType<typeof playedTrainingMove>;
type Display = { invisible: boolean; comments: boolean; evalOpen: boolean };

export default function MoveTrainingPanel({
  tab,
  file,
  game,
  mode,
  request,
}: {
  tab: string;
  file: string;
  game: number;
  mode: MoveTrainingMode;
  request: TrainingRequest | null;
}) {
  const { t } = useTranslation();
  const store = useContext(TreeStateContext)!;
  const jotai = useAtomStore();
  const color = useStore(store, (state) => state.headers.orientation || "white");
  const start = useStore(store, (state) => state.headers.start) ?? rootPath;
  const buildCatalog = useMemo(
    () => memoize((root: TreeNode) => buildMoveTrainingCatalog(root, color, start)),
    [color, start],
  );
  const catalog = useStore(store, (state) => buildCatalog(state.root));
  const legacy = useAtomValue(deckAtomFamily({ file, game }));
  const migrated = useMemo(() => migrateLegacyCards(legacy.positions), [legacy.positions]);
  const recordsAtom = moveTrainingDeckFamily(file);
  const [records, writeRecords] = useAtom(recordsAtom);
  const [prompt, setPrompt] = useAtom(moveTrainingPromptFamily(tab));
  const requestAtom = moveTrainingRequestFamily(tab);
  const displayAtom = moveTrainingDisplayFamily(tab);
  const setLegacyPhase = useSetAtom(practiceStateFamily(tab));
  const autoDifficulty = useAtomValue(practiceAutoDifficultyAtom);
  const [session, setSession] = useState<Session | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [completed, setCompleted] = useState(false);
  const previousDisplay = useRef<Display | null>(null);
  const handledRequest = useRef<TrainingRequest | null>(null);
  const handledAttempt = useRef<TrainingPrompt["attempt"]>(undefined);
  const ratedAttempt = useRef<TrainingPrompt["attempt"]>(undefined);
  const onPosition = useStore(
    store,
    (state) =>
      !!prompt &&
      prompt.target.fen === state.currentNode().fen &&
      equal(prompt.target.parentPath, state.position),
  );
  const { goToMove, setPracticePath } = store.getState();

  function cardFor(move: TrainingMove) {
    return records[move.id]?.card ?? migrated.get(move.id) ?? unreviewed;
  }

  function record(move: TrainingMove, grade: Grade) {
    const existing = jotai.get(recordsAtom);
    const before = existing[move.id]?.card ?? migrated.get(move.id) ?? unreviewed;
    try {
      writeRecords({
        ...existing,
        [move.id]: { card: schedulePracticeReview(before, grade).card, lastRating: grade },
      });
      return true;
    } catch {
      try {
        writeRecords(existing);
      } catch {
        // The saved version remains available even if storage is full.
      }
      notifications.show({
        color: "red",
        message: t(
          "Board.Practice.ReviewSaveFailed",
          "Chessora couldn't save this review. Free some storage and try again.",
        ),
      });
      return false;
    }
  }

  function clearPrompt() {
    setPrompt(null);
    setPracticePath(null);
    if (previousDisplay.current) {
      jotai.set(displayAtom, previousDisplay.current);
      previousDisplay.current = null;
    }
    if (handledRequest.current && jotai.get(requestAtom) === handledRequest.current) {
      jotai.set(requestAtom, null);
    }
  }

  const cleanUp = useEffectEvent(clearPrompt);
  useEffect(() => () => cleanUp(), []);

  function finish(done = false) {
    setSession(null);
    setFeedback(null);
    setCompleted(done);
    clearPrompt();
  }

  function showMove(target: TrainingMove) {
    previousDisplay.current ??= jotai.get(displayAtom);
    setLegacyPhase({ phase: "idle" });
    jotai.set(displayAtom, { invisible: true, comments: false, evalOpen: false });
    goToMove(target.parentPath);
    setPracticePath(target.parentPath);
    setFeedback(null);
    setPrompt({ file, game, target, startedAt: Date.now() });
  }

  function begin(scope: MoveTrainingScope, moves: TrainingMove[]) {
    if (!moves.length) return;
    setCompleted(false);
    setSession({ catalog, scope, remaining: moves });
    showMove(moves[0]);
  }

  const practiseRequest = useEffectEvent((next: TrainingRequest) => {
    handledRequest.current = next;
    const move = requestedAlternative(store.getState().root, color, next.path);
    if (move) {
      begin("single", [move]);
    } else {
      finish();
    }
  });
  useEffect(() => {
    if (request && request !== handledRequest.current) practiseRequest(request);
  }, [request]);

  const cancelEditedReview = useEffectEvent(() => {
    if (session && session.catalog !== catalog) finish();
  });
  useEffect(() => cancelEditedReview(), [catalog]);

  const acceptAttempt = useEffectEvent(() => {
    const attempt = prompt?.attempt;
    if (
      !session ||
      !prompt ||
      !attempt ||
      handledAttempt.current === attempt ||
      session.catalog !== catalog
    ) {
      return;
    }
    handledAttempt.current = attempt;
    const parent = exactNodeAtPath(store.getState().root, prompt.target.parentPath);
    if (!parent) {
      finish();
      return;
    }
    const result = playedTrainingMove(
      parent,
      catalog,
      prompt.target,
      attempt.uci,
      session.remaining,
      session.scope,
    );
    if (result.kind === "incorrect") {
      if (!record(prompt.target, 1)) {
        showMove(prompt.target);
        return;
      }
    } else {
      const { move } = result;
      goToMove([...move.parentPath, move.childIndex]);
      playSound(move.san.includes("x"), /[+#]/.test(move.san));
    }
    setFeedback(result);
  });
  useEffect(() => acceptAttempt(), [prompt?.attempt]);

  function advance(played?: TrainingMove) {
    if (!session || !prompt || session.catalog !== catalog) return;
    const remaining = session.remaining.filter((move) =>
      session.scope === "any"
        ? move.position !== prompt.target.position
        : move.id !== (played ?? prompt.target).id,
    );
    if (!remaining.length) {
      finish(true);
      return;
    }
    setSession({ ...session, remaining });
    const continuation =
      session.scope === "all" && played
        ? nextSavedContinuation(store.getState().root, catalog, played, remaining)
        : undefined;
    showMove(continuation ?? remaining[0]);
  }

  function rate(grade: Grade) {
    if (
      feedback?.kind !== "correct" ||
      !prompt?.attempt ||
      !session ||
      session.catalog !== catalog ||
      ratedAttempt.current === prompt.attempt
    )
      return;
    if (!record(feedback.move, grade)) return;
    ratedAttempt.current = prompt.attempt;
    advance(feedback.move);
  }

  const autoRate = useEffectEvent((grade: Grade) => rate(grade));
  useEffect(() => {
    if (feedback?.kind === "correct" && autoDifficulty !== "none") {
      const timer = setTimeout(() => autoRate(Number(autoDifficulty) as Grade), 300);
      return () => clearTimeout(timer);
    }
  }, [feedback, autoDifficulty]);

  useHotkeys("1", () => rate(1), { enabled: feedback?.kind === "correct" });
  useHotkeys("2", () => rate(2), { enabled: feedback?.kind === "correct" });
  useHotkeys("3", () => rate(3), { enabled: feedback?.kind === "correct" });
  useHotkeys("4", () => rate(4), { enabled: feedback?.kind === "correct" });
  useHotkeys("space", () => advance(), { enabled: feedback?.kind === "incorrect" });

  if (session && prompt && session.catalog === catalog) {
    return (
      <Stack p="sm" gap="sm">
        <Group justify="space-between">
          <Text size="sm">
            {t("Board.Practice.MoveReviewsLeft", "Remaining reviews: {{number}}", {
              number: session.remaining.length,
            })}
          </Text>
          <Button size="compact-xs" variant="subtle" onClick={() => finish()}>
            {t("Common.Stop")}
          </Button>
        </Group>
        {feedback?.kind === "correct" ? (
          <>
            <Text size="sm" aria-live="polite">
              {t("Board.Practice.ApprovedMovePlayed", "{{move}} is an approved move.", {
                move: feedback.move.san,
              })}
            </Text>
            <QualityRatingPanel
              onRate={rate}
              card={cardFor(feedback.move)}
              timeTaken={prompt.attempt?.timeTaken}
            />
          </>
        ) : feedback?.kind === "incorrect" ? (
          <Alert color="red" title={t("Common.Incorrect")} role="status">
            <Stack gap="xs">
              <Text size="sm">
                {t("Board.Practice.CorrectMoveWas", { move: prompt.target.san })}
              </Text>
              <Button size="xs" variant="light" onClick={() => advance()}>
                {t("Board.Practice.NextPosition")}
              </Button>
            </Stack>
          </Alert>
        ) : feedback?.kind === "other" ? (
          <Alert
            title={t("Board.Practice.ApprovedMovePlayed", "{{move}} is an approved move.", {
              move: feedback.move.san,
            })}
            role="status"
          >
            <Stack gap="xs">
              <Text size="sm">
                {t(
                  "Board.Practice.DifferentMove",
                  "Recall a different continuation for this review.",
                )}
              </Text>
              <Group>
                <Button size="xs" onClick={() => showMove(prompt.target)}>
                  {t("Board.Practice.RetryMove", "Try again")}
                </Button>
                <Button size="xs" variant="subtle" onClick={() => advance()}>
                  {t("Board.Practice.NextPosition")}
                </Button>
              </Group>
            </Stack>
          </Alert>
        ) : (
          <Paper p="sm" withBorder>
            {onPosition ? (
              <Text size="sm">
                {session.scope === "primary"
                  ? t("Board.Practice.RecallPrimary", "Recall the primary move.")
                  : session.scope === "single"
                    ? t("Board.Practice.RecallSelected", "Recall the selected alternative.")
                    : t("Board.Practice.MakeYourMove")}
              </Text>
            ) : (
              <Button size="xs" onClick={() => showMove(prompt.target)}>
                {t("Board.Practice.GoBackToPosition")}
              </Button>
            )}
          </Paper>
        )}
      </Stack>
    );
  }

  if (mode === "off") return null;
  const queue = reviewQueue(catalog.moves, mode, cardFor);
  return (
    <Stack p="sm" gap="sm">
      {completed && (
        <Text role="status">{t("Board.Practice.MoveReviewComplete", "Move review complete.")}</Text>
      )}
      {queue.length ? (
        <Button
          variant="light"
          onClick={() => begin(mode, reviewQueue(catalog.moves, mode, cardFor))}
        >
          {mode === "all"
            ? t("Board.Practice.TrainApprovedMoves", "Train approved moves ({{number}})", {
                number: queue.length,
              })
            : t("Board.Practice.ReviewDueMoves", "Review due moves ({{number}})", {
                number: queue.length,
              })}
        </Button>
      ) : (
        <Text size="sm" c="dimmed">
          {catalog.moves.length
            ? t("Board.Practice.NoApprovedMovesDue", "No approved moves are due in this mode.")
            : t(
                "Board.Practice.NoApprovedMoves",
                "Use the move menu to approve moves for training.",
              )}
        </Text>
      )}
    </Stack>
  );
}
