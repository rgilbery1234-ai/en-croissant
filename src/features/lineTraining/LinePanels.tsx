import {
  Alert,
  Badge,
  Button,
  Divider,
  Group,
  Modal,
  NativeSelect,
  Pagination,
  Paper,
  Progress,
  Popover,
  Switch,
  SimpleGrid,
  Stack,
  Text,
  UnstyledButton,
} from "@mantine/core";
import { useAtomValue } from "jotai";
import { useHotkeys } from "react-hotkeys-hook";
import { useTranslation } from "react-i18next";
import {
  PracticeAllButton,
  PracticeFeedbackHeading,
  PracticeFeedbackPanel,
  PracticeProgress,
  PracticeStartButton,
  QualityRatingPanel,
} from "@/components/panels/practice/PracticePresentation";
import { MoveNavigation } from "@/components/common/MoveControls";
import { keyMapAtom } from "@/state/keybinds";
import { IconBulb, IconRoute, IconSettings } from "@tabler/icons-react";
import {
  lazy,
  memo,
  Suspense,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import classes from "./LinePanels.module.css";
import { type Line, lineText, type Settings, status } from "./lines";
import { playedMoveRows } from "./presentation";
import { loadLogs, type Review } from "./storage";
import type { LineTraining } from "./useLineTraining";

const LineScope = lazy(() => import("./LineScope"));
const LineOpening = lazy(() => import("./LineOpening"));

type Props = { trainer: LineTraining };
function LineStats({ trainer }: Props) {
  const { stats, lines } = trainer;
  const completed = stats.Due + stats.Practiced;
  const progress = lines.length ? Math.round((100 * completed) / lines.length) : 0;
  return (
    <PracticeProgress
      label="Progress (lines)"
      ariaLabel="Line deck progress"
      progressText={`${completed} / ${lines.length} · ${progress}%`}
      stats={{
        practiced: stats.Practiced,
        due: stats.Due,
        unseen: stats.Unseen,
        total: lines.length,
      }}
    />
  );
}

function LineLogs({ scope, close }: { scope: string; close: () => void }) {
  const [logs, setLogs] = useState<Review["record"][]>();
  const [error, setError] = useState(false);
  const [page, setPage] = useState(1);
  useEffect(() => {
    loadLogs(scope).then(
      (rows) => setLogs(rows.reverse()),
      () => setError(true),
    );
  }, [scope]);
  return (
    <Modal opened onClose={close} title="Line reviews" size="lg">
      {error ? (
        "Could not load reviews."
      ) : !logs ? (
        "Loading…"
      ) : !logs.length ? (
        "No line reviews yet."
      ) : (
        <Stack gap="xs">
          {logs.length > 20 && (
            <Pagination
              size="xs"
              total={Math.ceil(logs.length / 20)}
              value={page}
              onChange={setPage}
            />
          )}
          {logs
            .slice((page - 1) * 20, page * 20)
            .map(({ log, moves, nextDue, mistakes, completed, assisted }, i) => (
              <Paper key={i} withBorder p="sm">
                <Group justify="space-between">
                  <Badge color={["gray", "red", "orange", "blue", "green"][log.rating]}>
                    {["", "Again", "Hard", "Good", "Easy"][log.rating]}
                  </Badge>
                  <Text size="xs">{log.review.toLocaleString()}</Text>
                </Group>
                <Text size="sm" my={4}>
                  {moves}
                </Text>
                <Text c="dimmed" size="xs">
                  {completed ? "Completed" : "Stopped at mistake"}
                  {assisted && " · Assisted"} · Next review {nextDue.toLocaleString()}
                </Text>
                {mistakes.map((m, n) => (
                  <Text key={n} c="red" size="xs">
                    Expected {m.expected}, played {m.played}
                  </Text>
                ))}
              </Paper>
            ))}
        </Stack>
      )}
    </Modal>
  );
}

export function LineStart({
  trainer,
  ...scope
}: Props & {
  file: string;
  chapter: number;
  name?: string;
  expanded: boolean;
  toggle: () => void;
  children?: ReactNode;
}) {
  const { stats, deck, lines, settings, marked, setSettings, viewer, showViewer, error } = trainer;
  const [options, toggle] = useState(false);
  const [logs, showLogs] = useState(false);
  const change = (patch: Partial<Settings>) => setSettings((prev) => ({ ...prev, ...patch }));
  const due = stats.Due + stats.Unseen;
  const [reset, showReset] = useState(false);
  if (trainer.summary) return <LineSummary trainer={trainer} />;
  return (
    <Stack gap={6}>
      <Group justify="space-between" wrap="nowrap" gap={6}>
        <Text size="xs" fw={600} truncate title={scope.name}>
          {scope.name || "Repertoire"}
        </Text>
        <Popover opened={options} onChange={toggle} position="top-end" withinPortal width={285}>
          <Popover.Target>
            <Button
              size="compact-xs"
              variant="subtle"
              leftSection={<IconSettings size={14} />}
              onClick={() => toggle(!options)}
            >
              Options
            </Button>
          </Popover.Target>
          <Popover.Dropdown>
            <Stack gap="xs">
              <NativeSelect
                size="xs"
                label="Starting position"
                aria-label="Start lines from"
                value={settings.start}
                onChange={(e) =>
                  trainer.selectStartingPoint(e.currentTarget.value as Settings["start"])
                }
                data={[
                  { value: "beginning", label: "Beginning of repertoire" },
                  {
                    value: "marked",
                    label: "Marked starting position",
                  },
                  { value: "current", label: "Current board position" },
                ]}
              />
              {settings.start === "current" && (
                <Button
                  size="compact-xs"
                  variant="subtle"
                  onClick={() => trainer.selectStartingPoint("current")}
                >
                  Use board position
                </Button>
              )}

              <Switch
                size="xs"
                label="Merge transposed lines"
                checked={settings.mergeTransposed !== false}
                onChange={(event) => change({ mergeTransposed: event.currentTarget.checked })}
              />
              <SimpleGrid cols={2} spacing="xs">
                <NativeSelect
                  label="Opponent"
                  size="xs"
                  value={settings.method}
                  onChange={(e) => change({ method: e.currentTarget.value as Settings["method"] })}
                  data={[
                    { value: "uniform", label: "Uniform" },
                    { value: "database", label: "Database frequency" },
                    { value: "adaptive", label: "Adaptive" },
                    { value: "sequential", label: "Sequential" },
                  ]}
                />
                <NativeSelect
                  label="Mistakes"
                  size="xs"
                  value={settings.policy}
                  onChange={(e) => change({ policy: e.currentTarget.value as Settings["policy"] })}
                  data={[
                    { value: "strict", label: "Strict" },
                    { value: "learning", label: "Learning" },
                  ]}
                />
                <NativeSelect
                  label="Session length"
                  size="xs"
                  value={settings.limit}
                  onChange={(e) => change({ limit: Number(e.currentTarget.value) })}
                  data={["5", "10", "20", { value: "0", label: "All eligible" }]}
                />
                <NativeSelect
                  label="Opponent delay"
                  size="xs"
                  value={settings.delay}
                  onChange={(e) => change({ delay: Number(e.currentTarget.value) })}
                  data={[150, 300, 500, 750, 1000, 1500, 2000].map((ms) => ({
                    value: String(ms),
                    label: ms + " ms",
                  }))}
                />
                {settings.method === "database" && (
                  <Text style={{ gridColumn: "1/-1" }} c="dimmed" size="xs">
                    Uses available reference statistics. Falls back to uniform selection.
                  </Text>
                )}
              </SimpleGrid>
            </Stack>
          </Popover.Dropdown>
        </Popover>
      </Group>
      {settings.start !== "beginning" && (
        <Text size="xs" c="dimmed">
          {settings.start === "current"
            ? "From selected board position"
            : marked
              ? "From marked position"
              : trainer.invalidMark
                ? "Marked position is invalid. Set a new mark or choose another starting point."
                : "No starting position is marked. Mark a position or choose another starting point."}
        </Text>
      )}
      {deck && <LineStats trainer={trainer} />}
      {error && <Alert color="red">{error}</Alert>}
      <Group className={classes.startRow} gap="xs" wrap="nowrap">
        <PracticeStartButton
          icon={<IconRoute size={20} />}
          count={due}
          disabled={!deck || !due || (settings.start === "marked" && !marked)}
          onClick={() => trainer.start(false)}
        >
          Start Line Practice
        </PracticeStartButton>
        <PracticeAllButton
          label="Practise All Lines"
          disabled={!deck || !lines.length || (settings.start === "marked" && !marked)}
          onClick={() => trainer.start(true)}
        />
      </Group>
      {(!deck || !lines.length) && !error && (
        <Text size="xs" c="dimmed" role="status">
          {!deck ? "Loading line progress…" : "No saved responses from this position."}
        </Text>
      )}
      <Group gap="xs">
        <Button variant="subtle" size="compact-xs" onClick={() => showViewer(!viewer)}>
          {viewer ? "Tree notation" : "Show all lines"}
        </Button>
        <Button variant="subtle" size="compact-xs" onClick={() => showLogs(true)}>
          Show line logs
        </Button>
        <Button
          size="compact-xs"
          variant="subtle"
          color="red"
          disabled={!deck}
          onClick={() => showReset(true)}
        >
          Reset lines
        </Button>
      </Group>
      <Suspense fallback={null}>
        <LineScope trainer={trainer} {...scope} />
      </Suspense>
      {logs && <LineLogs scope={trainer.scope} close={() => showLogs(false)} />}
      {reset && <ResetLines trainer={trainer} close={() => showReset(false)} />}
    </Stack>
  );
}

function LineSummary({ trainer }: Props) {
  const summary = trainer.summary!;
  const seconds = Math.floor(((summary.ended ?? Date.now()) - summary.started) / 1000);
  const time = seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`;
  return (
    <Stack gap="sm" py="sm" data-line-summary>
      <Text size="md" fw={600}>
        Practice complete
      </Text>
      <SimpleGrid cols={3} spacing="xs">
        {[
          ["Lines reviewed", summary.reviewed.length],
          ["Lines to revisit", summary.missed.length],
          ["Time studied", time],
        ].map(([label, value]) => (
          <div key={label}>
            <Text size="xs" c="dimmed">
              {label}
            </Text>
            <Text size="sm" fw={600}>
              {value}
            </Text>
          </div>
        ))}
      </SimpleGrid>
      {summary.missed.length > 0 && (
        <Button size="sm" onClick={() => trainer.repeat(true)}>
          Review missed lines ({summary.missed.length})
        </Button>
      )}
      <Group grow gap="xs">
        <Button size="sm" variant="default" onClick={() => trainer.repeat(false)}>
          Practise again
        </Button>
        <Button size="sm" variant="subtle" onClick={trainer.finishSummary}>
          Finish
        </Button>
      </Group>
    </Stack>
  );
}

function ResetLines({ trainer, close }: Props & { close: () => void }) {
  const [entire, setEntire] = useState(!trainer.selectedBranch?.length);
  const [preview, setPreview] = useState<Awaited<ReturnType<LineTraining["resetPreview"]>>>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useRef(trainer.resetPreview);
  load.current = trainer.resetPreview;
  useEffect(() => {
    let cancelled = false;
    load.current(entire).then(
      (result) => {
        if (!cancelled) setPreview(result);
      },
      () => {
        if (!cancelled) setError("Could not read the affected line schedules.");
      },
    );
    return () => {
      cancelled = true;
    };
  }, [entire]);
  return (
    <Modal title="Reset line progress" opened onClose={() => !busy && close()}>
      <Stack gap="sm">
        <NativeSelect
          label="Scope"
          value={entire ? "all" : "branch"}
          disabled={busy}
          onChange={(event) => {
            setPreview(undefined);
            setError("");
            setEntire(event.currentTarget.value === "all");
          }}
          data={[
            ...(trainer.selectedBranch?.length
              ? [{ value: "branch", label: "Selected branch" }]
              : []),
            { value: "all", label: "Entire repertoire file" },
          ]}
        />
        <Text size="sm">
          {preview
            ? `${preview.count} ${preview.count === 1 ? "line schedule" : "line schedules"} with saved progress or reviews will be cleared in this scope.`
            : "Counting saved line schedules…"}{" "}
          The previous line records will be archived. Position training, bookmarks and PGNs are
          kept.
        </Text>
        {error && <Alert color="red">{error}</Alert>}
        <Group justify="end">
          <Button variant="default" onClick={close} disabled={busy}>
            Cancel
          </Button>
          <Button
            color="red"
            loading={busy}
            disabled={!preview?.count}
            onClick={async () => {
              setBusy(true);
              try {
                await trainer.reset(preview!);
                close();
              } catch (cause) {
                setError(String(cause));
              } finally {
                setBusy(false);
              }
            }}
          >
            Reset lines
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

export function LineSession({ trainer }: Props) {
  const { t } = useTranslation();
  const { run, pending, error, number, total } = trainer.session!;
  const mistake = run.feedback ?? run.mistakes.at(-1);
  const failed = run.phase === "failed";
  const completed = number - 1;
  const progress = Math.round((100 * completed) / total);
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const container = panel.current?.closest('[role="tabpanel"]');
    if (container) container.scrollTop = 0;
  }, []);
  return (
    <Stack ref={panel} gap="xs" data-line-phase={run.phase}>
      <LineStats trainer={trainer} />
      <Group justify="space-between" align="start" wrap="nowrap">
        <Stack gap={2} miw={0}>
          <Text size="xs" c="dimmed">
            Line {number} of {total}
          </Text>
          <Suspense
            fallback={
              <Text fw={600} size="sm">
                Line practice
              </Text>
            }
          >
            <LineOpening positions={run.line.nodes} ply={run.ply} />
          </Suspense>
        </Stack>
        <Button
          size="compact-xs"
          variant="light"
          color="red"
          onClick={trainer.stop}
          disabled={!!pending && !error}
        >
          {t("Common.Stop")}
        </Button>
      </Group>

      <div data-line-actions>
        {run.phase === "rate" && run.ratings && !pending ? (
          <QualityRatingPanel
            heading="Line complete"
            onRate={trainer.rate}
            times={{
              1: run.ratings[1].card.due,
              2: run.ratings[2].card.due,
              3: run.ratings[3].card.due,
              4: run.ratings[4].card.due,
            }}
          />
        ) : (
          <PracticeFeedbackPanel>
            {error ? (
              <Stack gap="xs" align="center">
                <PracticeFeedbackHeading tone="red">
                  Review could not be saved
                </PracticeFeedbackHeading>
                <Text size="sm" c="dimmed">
                  {error}
                </Text>
                <Button size="sm" variant="light" onClick={trainer.retrySave}>
                  Retry save
                </Button>
              </Stack>
            ) : pending ? (
              <Text ta="center" size="sm" c="dimmed" role="status">
                Saving review…
              </Text>
            ) : failed ? (
              <Stack gap="xs" align="center">
                <PracticeFeedbackHeading tone="red">
                  {run.ply === run.line.path.length ? "Completed with help" : "Line failed"}
                </PracticeFeedbackHeading>
                {mistake && (
                  <Text size="sm" c="dimmed">
                    Expected {mistake.expected}, you played {mistake.played}.
                  </Text>
                )}
                <Text size="xs" c="dimmed">
                  Rated Again
                </Text>
                <Group gap="xs" justify="center">
                  <Button variant="default" size="sm" onClick={trainer.retry}>
                    Retry line
                  </Button>
                  <Button variant="light" size="sm" onClick={trainer.next}>
                    {number < total ? "Next line" : "Finish"}
                  </Button>
                </Group>
              </Stack>
            ) : (
              <Stack gap="xs" align="center">
                {run.feedback && (
                  <PracticeFeedbackHeading tone="red">Try again</PracticeFeedbackHeading>
                )}
                <Group gap="xs" justify="center">
                  <Text ta="center" size="sm" c="dimmed" role="status">
                    {run.phase === "opponent"
                      ? "Opponent to move"
                      : t("Board.Practice.MakeYourMove")}
                  </Text>
                  <Button
                    variant="light"
                    size="compact-xs"
                    leftSection={<IconBulb size={14} />}
                    disabled={run.phase !== "user"}
                    onClick={() => trainer.hint(false)}
                  >
                    Tip
                  </Button>
                  <Button
                    variant="light"
                    size="compact-xs"
                    disabled={run.phase !== "user"}
                    onClick={() => trainer.hint(true)}
                  >
                    Solution
                  </Button>
                </Group>
                {run.feedback && mistake && (
                  <Text size="sm" c="dimmed">
                    Expected {mistake.expected}, you played {mistake.played}.
                  </Text>
                )}
                {run.hint && (
                  <Text size="sm" c="dimmed" role="status">
                    {run.hint}
                  </Text>
                )}
                {(run.assisted || run.mistakes.length > 0) && (
                  <Text size="xs" c="dimmed">
                    This attempt will be rated Again.
                  </Text>
                )}
              </Stack>
            )}
          </PracticeFeedbackPanel>
        )}
      </div>

      <Stack gap={4}>
        <Group justify="space-between" wrap="nowrap">
          <Text size="xs" fw={500}>
            Session progress
          </Text>
          <Text size="xs" c="dimmed">
            {completed} / {total} · {progress}%
          </Text>
        </Group>
        <Progress size="sm" value={progress} aria-label="Line session progress" />
      </Stack>
    </Stack>
  );
}

type ReviewNavigation = LineTraining["navigateReview"];

function ReviewControls({ navigate }: { navigate: ReviewNavigation }) {
  const keys = useAtomValue(keyMapAtom);
  useHotkeys(keys.PREVIOUS_MOVE.keys, () => navigate("previous"));
  useHotkeys(keys.NEXT_MOVE.keys, () => navigate("next"));
  useHotkeys(keys.GO_TO_START.keys, () => navigate("first"));
  useHotkeys(keys.GO_TO_END.keys, () => navigate("last"));
  useHotkeys(keys.GO_TO_BRANCH_START.keys, () => navigate("first"));
  useHotkeys(keys.GO_TO_BRANCH_END.keys, () => navigate("last"));
  return (
    <div className={classes.reviewControls}>
      <MoveNavigation
        start={() => navigate("first")}
        previous={() => navigate("previous")}
        next={() => navigate("next")}
        end={() => navigate("last")}
      />
    </div>
  );
}

const PlayedMoves = memo(function PlayedMoves({
  line,
  ply,
  end,
  selected,
  navigate,
}: {
  line: Line;
  ply: number;
  end?: number;
  selected?: number;
  navigate?: ReviewNavigation;
}) {
  const rows = playedMoveRows(line.nodes, line.start, end ?? ply);
  let index = line.start;
  const move = (san: string, at: number) =>
    navigate ? (
      <UnstyledButton
        fz="sm"
        aria-current={selected === at ? "step" : undefined}
        className={classes.reviewMove}
        onClick={() => navigate(at)}
      >
        {san}
        {at > ply && (
          <Text component="span" size="xs" c="dimmed">
            {" "}
            (correction)
          </Text>
        )}
      </UnstyledButton>
    ) : (
      <Text component="span" size="sm">
        {san}
      </Text>
    );
  return (
    <Paper withBorder flex={1} className={classes.playedPane} data-played-moves>
      <Text size="sm" fw={600} className={classes.playedHeading}>
        Moves played
      </Text>
      {rows.length ? (
        <ol className={classes.playedList} aria-label="Moves played in this attempt">
          {rows.map(({ number, white, black }, row) => (
            <li key={number} data-last={(!navigate && row === rows.length - 1) || undefined}>
              <Text component="span" size="xs" c="dimmed">
                {number}
                {white ? "." : "…"}
              </Text>
              {white && move(white, ++index)}
              {black && move(black, ++index)}
            </li>
          ))}
        </ol>
      ) : (
        <Text size="xs" c="dimmed" className={classes.playedEmpty}>
          Moves will appear as you play.
        </Text>
      )}
      {navigate && <ReviewControls navigate={navigate} />}
    </Paper>
  );
});

export function LineNotation({ trainer, openExplorer }: Props & { openExplorer?: () => void }) {
  const run = trainer.session?.run;
  return run ? (
    <PlayedMoves
      line={run.line}
      ply={run.ply}
      end={trainer.reviewEnd}
      selected={trainer.reviewPly}
      navigate={trainer.reviewEnd === undefined ? undefined : trainer.navigateReview}
    />
  ) : (
    <SavedLineNotation trainer={trainer} openExplorer={openExplorer} />
  );
}

function SavedLineNotation({ trainer, openExplorer }: Props & { openExplorer?: () => void }) {
  const [page, setPage] = useState(1);
  const { listed } = trainer;
  const { lines, alternativesById } = useMemo(() => {
    const alternativesById = new Map(
      trainer.groups
        .filter((group) => group.alternatives.length > 0)
        .map((group) => [group.line.id, group.alternatives]),
    );
    const archived = new Set([...alternativesById.values()].flat().map((line) => line.id));
    return { lines: listed.filter((line) => !archived.has(line.id)), alternativesById };
  }, [trainer.groups, listed]);
  const automatic = useMemo(() => new Set(trainer.lines.map((line) => line.id)), [trainer.lines]);
  const max = Math.max(1, Math.ceil(lines.length / 25));
  const current = Math.min(max, page);
  return (
    <Paper withBorder flex={1} style={{ overflow: "hidden" }} data-line-viewer>
      <Stack h="100%" gap={4}>
        <Group justify="space-between" p="xs">
          <Button size="compact-xs" variant="light" onClick={() => trainer.showViewer(false)}>
            Tree notation
          </Button>
          {openExplorer && (
            <Button size="compact-xs" variant="subtle" onClick={openExplorer}>
              Repertoire Explorer
            </Button>
          )}
          {max > 1 && (
            <Pagination size="xs" total={max} value={current} onChange={setPage} siblings={0} />
          )}
        </Group>
        <Divider />
        <Stack key={current} gap={0} style={{ overflowY: "auto" }}>
          {!lines.length && (
            <Text size="sm" p="sm">
              No lines at this starting position.
            </Text>
          )}
          {lines.slice((current - 1) * 25, current * 25).map((line, i) => {
            const alternatives = alternativesById.get(line.id);
            return (
              <Paper key={line.id} p="xs">
                <SavedLine
                  trainer={trainer}
                  line={line}
                  number={(current - 1) * 25 + i + 1}
                  manual={!automatic.has(line.id)}
                />
                {alternatives && (
                  <details className={classes.alternatives}>
                    <Text component="summary" size="xs" c="dimmed">
                      {alternatives.length} transposed move{" "}
                      {alternatives.length === 1 ? "order" : "orders"}
                    </Text>
                    {alternatives.map((line) => (
                      <SavedLine key={line.id} trainer={trainer} line={line} manual />
                    ))}
                  </details>
                )}
              </Paper>
            );
          })}
        </Stack>
      </Stack>
    </Paper>
  );
}

function SavedLine({
  trainer,
  line,
  number,
  manual,
}: Props & {
  line: Line;
  number?: number;
  manual: boolean;
}) {
  const { deck } = trainer;
  const entry = deck?.get(line.id);
  return (
    <>
      <UnstyledButton onClick={() => trainer.study(line)} title="Study this line in tree notation">
        <Text size="sm" component="span">
          {number && <b>{number}. </b>}
          {lineText(line)}
        </Text>
      </UnstyledButton>
      <Group justify="space-between" mt={4}>
        <Text size="xs" c="dimmed">
          {deck ? status(entry) : "—"}
          {entry && " · " + entry.card.due.toLocaleString()}
          {manual && " · Manual only"}
        </Text>
        <Button
          size="compact-xs"
          color="teal"
          variant="subtle"
          disabled={!deck}
          onClick={() => trainer.start(true, line)}
        >
          Practise
        </Button>
      </Group>
    </>
  );
}
