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
import { IconBook, IconRoute, IconSettings } from "@tabler/icons-react";
import {
  lazy,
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
import { loadLogs, type Review } from "./storage";
import type { LineTraining } from "./useLineTraining";

const LineScope = lazy(() => import("./LineScope"));

type Props = { trainer: LineTraining };
const accuracy = (right: number, wrong: number) =>
  right + wrong ? Math.round((100 * right) / (right + wrong)) + "%" : "—";

export function LineStats({ trainer }: Props) {
  const { stats, session, lines } = trainer;
  const completed = stats.Due + stats.Practiced;
  const progress = lines.length ? Math.round((100 * completed) / lines.length) : 0;
  const { correct, incorrect } = session ?? stats;
  return (
    <Stack gap="xs">
      <Stack gap="xs" className={classes.summary}>
        <Group justify="space-between">
          <Text size="xs" fw={500}>
            Progress (lines)
          </Text>
          <Text size="xs" c="dimmed">
            {completed} / {lines.length} · {progress}%
          </Text>
        </Group>
        <Progress size="sm" value={progress} color="teal" />
        <SimpleGrid cols={3} spacing="xs">
          {(["Practiced", "Due", "Unseen"] as const).map((label, i) => (
            <Paper key={label} withBorder px="xs" py={6}>
              <Text fz={10} tt="uppercase" c="dimmed" fw={600}>
                {label}
              </Text>
              <Text fw={700} c={["teal", "yellow", "gray"][i]}>
                {stats[label]}
              </Text>
            </Paper>
          ))}
        </SimpleGrid>
      </Stack>
      {session && (
        <Group className={classes.counts} gap="sm" justify="space-between">
          <Text size="xs" c="green">
            Correct {correct}
          </Text>
          <Text size="xs" c="red">
            Incorrect {incorrect}
          </Text>
          <Text size="xs">Accuracy {accuracy(correct, incorrect)}</Text>
          <Text size="xs">Streak {session.streak}</Text>
        </Group>
      )}
    </Stack>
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
              color="teal"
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
                    label: marked ? "Marked starting position" : "Marked position (beginning)",
                  },
                  { value: "current", label: "Current board position" },
                ]}
              />
              {settings.start === "current" && (
                <Button
                  size="compact-xs"
                  variant="subtle"
                  color="teal"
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
      <Suspense fallback={null}>
        <LineScope trainer={trainer} {...scope} />
      </Suspense>
      {settings.start !== "beginning" && (
        <Text size="xs" c="dimmed">
          {settings.start === "current"
            ? "From selected board position"
            : marked
              ? "From marked position"
              : "From beginning · no marked position"}
        </Text>
      )}
      <LineStats trainer={trainer} />
      {error && <Alert color="red">{error}</Alert>}
      <Group className={classes.startRow} gap="xs" wrap="nowrap">
        <Button
          variant="light"
          color="teal"
          flex={1}
          size="sm"
          leftSection={<IconRoute size={18} />}
          justify="space-between"
          disabled={!deck || !due}
          onClick={() => trainer.start(false)}
          rightSection={
            <Badge variant="white" color="teal" size="sm">
              {due}
            </Badge>
          }
        >
          Start Line Practice
        </Button>
        <Button
          variant="light"
          color="gray"
          size="sm"
          leftSection={<IconBook size={16} />}
          disabled={!deck || !lines.length}
          aria-label="Practise All Lines"
          title="Practise All Lines"
          onClick={() => trainer.start(true)}
        >
          All
        </Button>
      </Group>
      {(!deck || !lines.length) && !error && (
        <Text size="xs" c="dimmed" role="status">
          {!deck ? "Loading line progress…" : "No saved responses from this position."}
        </Text>
      )}
      <Group gap="xs">
        <Button variant="subtle" color="teal" size="compact-xs" onClick={() => showViewer(!viewer)}>
          {viewer ? "Tree notation" : "Show all lines"}
        </Button>
        <Button variant="subtle" color="teal" size="compact-xs" onClick={() => showLogs(true)}>
          Show line logs
        </Button>
      </Group>
      {logs && <LineLogs scope={trainer.scope} close={() => showLogs(false)} />}
    </Stack>
  );
}

export function LineSession({ trainer, children }: Props & { children: ReactNode }) {
  const session = trainer.session!;
  const { run, pending, error } = session;
  const mistake = run.feedback ?? run.mistakes.at(-1);
  const failed = run.phase === "failed";
  const number = session.number;
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const container = panel.current?.closest('[role="tabpanel"]');
    if (container) container.scrollTop = 0;
  }, []);
  return (
    <Stack ref={panel} gap="sm" className={classes.session} data-line-phase={run.phase}>
      <Paper withBorder p="sm" className={classes.question}>
        <Stack align="center" gap="xs" className={classes.controls}>
          <Group w="100%" justify="space-between" wrap="nowrap">
            <Text size="xs" c="dimmed">
              Line {number} of {session.total}
            </Text>
            <Button
              size="compact-sm"
              variant="light"
              color="red"
              onClick={trainer.stop}
              disabled={!!pending && !error}
            >
              Stop
            </Button>
          </Group>
          {failed && (
            <Text fw={600} c="red">
              {run.ply === run.line.path.length ? "Completed with help" : "Line failed"}
              {!pending && " · Rated Again"}
            </Text>
          )}
          {(failed || run.feedback) && mistake && (
            <Text c="red" size="sm">
              Expected {mistake.expected}, you played {mistake.played}
            </Text>
          )}
          {run.phase === "opponent" && <Text size="sm">Opponent to move…</Text>}
          {run.phase === "user" && (
            <>
              <Text size="sm">{run.feedback ? "Try again" : "Make your move on the board"}</Text>
              {run.hint && (
                <Text c="yellow" fw={600}>
                  {run.hint}
                </Text>
              )}
              {(run.assisted || run.mistakes.length > 0) && (
                <Text size="xs" c="dimmed">
                  This attempt will be rated Again.
                </Text>
              )}
            </>
          )}
          {error ? (
            <Alert color="red">
              Could not save this review. {error}{" "}
              <Button size="compact-xs" onClick={trainer.retrySave}>
                Retry save
              </Button>
            </Alert>
          ) : pending ? (
            <Text size="xs">Saving review…</Text>
          ) : (
            children
          )}
          <Group gap="xs" justify="center">
            {run.phase === "user" && (
              <>
                <Button
                  variant="light"
                  size="compact-sm"
                  color="yellow"
                  onClick={() => trainer.hint(false)}
                >
                  Tip
                </Button>
                <Button variant="light" size="compact-sm" onClick={() => trainer.hint(true)}>
                  Solution
                </Button>
              </>
            )}
            {failed && !pending && (
              <>
                <Button variant="light" size="compact-xs" onClick={trainer.retry}>
                  Retry line
                </Button>
                <Button variant="light" size="compact-xs" color="teal" onClick={trainer.next}>
                  {session.remaining.length && number < session.total ? "Next line" : "Finish"}
                </Button>
              </>
            )}
          </Group>
        </Stack>
      </Paper>
      <LineStats trainer={trainer} />
    </Stack>
  );
}

export function LineNotation({ trainer, openExplorer }: Props & { openExplorer?: () => void }) {
  const [page, setPage] = useState(1);
  const { session, listed } = trainer;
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
  if (session) {
    const { run } = session;
    return (
      <Paper withBorder p="md" flex={1} style={{ overflowY: "auto" }}>
        <Text size="xs" c="dimmed" mb="sm">
          Moves played
        </Text>
        <Text>{lineText(run.line, run.ply, run.line.start) || "—"}</Text>
      </Paper>
    );
  }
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
