import { Alert, Button, Group, Progress, Select, Stack, Text } from "@mantine/core";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import useSWR from "swr";
import { commands, type OpeningIndexPhase } from "@/bindings";
import { formatBytes, formatDuration, formatNumber } from "@/utils/format";
import { unwrap } from "@/utils/unwrap";

const capacities = [1, 5, 10, 20].map((n) => n * 1_000_000);
const activePhases: OpeningIndexPhase[] = ["discovering", "counting", "saving", "stopping"];

export default function OpeningIndexControl({
  file,
  gameCount,
}: {
  file: string;
  gameCount: number;
}) {
  const { t } = useTranslation();
  const { data, error, mutate } = useSWR(
    ["opening-index", file],
    () => commands.openingIndexStatus(file).then(unwrap),
    { refreshInterval: (status) => (status && activePhases.includes(status.phase) ? 750 : 0) },
  );
  const [selectedCapacity, setSelectedCapacity] = useState<number>();
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string>();
  const phaseLabels = {
    missing: t("Databases.OpeningIndex.Phase.missing"),
    discovering: t("Databases.OpeningIndex.Phase.discovering"),
    counting: t("Databases.OpeningIndex.Phase.counting"),
    saving: t("Databases.OpeningIndex.Phase.saving"),
    stopping: t("Databases.OpeningIndex.Phase.stopping"),
    paused: t("Databases.OpeningIndex.Phase.paused"),
    ready: t("Databases.OpeningIndex.Phase.ready"),
    failed: t("Databases.OpeningIndex.Phase.failed"),
  };
  const phase = data?.phase;
  const active = phase != null && activePhases.includes(phase);
  const paused = phase === "paused";
  const capacity =
    (paused ? data?.capacity : (selectedCapacity ?? data?.capacity)) ?? capacities[0];
  const ready = phase === "ready";
  const building = active || paused;
  const offersBuild = !active && (!ready || capacity !== data?.capacity);
  const diskEstimate = Math.max(gameCount * 61 * 46, capacity * 384) + 64 * 1024 * 1024;
  const message =
    actionError ?? data?.error ?? (error instanceof Error ? error.message : undefined);

  async function act(action: "start" | "pause" | "cancel") {
    setBusy(true);
    setActionError(undefined);
    try {
      unwrap(
        action === "start"
          ? await commands.startOpeningIndex(file, paused ? (data?.depth ?? null) : null, capacity)
          : await commands.stopOpeningIndex(file, action === "cancel"),
      );
      await mutate();
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  const percent = data?.total ? Math.min(100, (100 * data.processed) / data.total) : 0;
  return (
    <Stack gap={5}>
      <Text fw={600} size="sm">
        {t("Databases.OpeningIndex.Title")}
      </Text>
      {data && (
        <Text size="sm" c="dimmed" role="status">
          {phaseLabels[data.phase]}
          {data.storage_bytes > 0 ? ` · ${formatBytes(data.storage_bytes)}` : ""}
        </Text>
      )}
      {data && (active || paused) && data.total > 0 && (
        <>
          <Progress value={percent} size="sm" aria-label={t("Databases.OpeningIndex.Title")} />
          <Text size="xs" c="dimmed">
            {t("Databases.OpeningIndex.Processed", {
              pct: Math.floor(percent),
              done: formatNumber(data.processed),
              total: formatNumber(data.total),
            })}
            {data.games_per_second != null
              ? ` · ${t("Databases.OpeningIndex.Rate", { games: formatNumber(Math.round(data.games_per_second)) })}`
              : ""}
            {data.remaining_seconds != null && data.remaining_seconds >= 1
              ? ` · ${t("Databases.OpeningIndex.Remaining", { time: formatDuration(data.remaining_seconds * 1000) })}`
              : ""}
          </Text>
        </>
      )}
      {data && phase === "ready" && (
        <Text size="xs" c="dimmed">
          {t("Databases.OpeningIndex.ReadyDetail", {
            positions: formatNumber(data.positions),
            moves: data.depth / 2,
          })}
        </Text>
      )}
      {message && (
        <Alert color="red" p="xs">
          {message}
        </Alert>
      )}
      {!building && (
        <Select
          label={t("Databases.OpeningIndex.Capacity")}
          size="xs"
          allowDeselect={false}
          value={String(capacity)}
          data={capacities.map((value) => ({ value: String(value), label: formatNumber(value) }))}
          onChange={(value) => value && setSelectedCapacity(Number(value))}
        />
      )}
      {offersBuild && !paused && capacity > capacities[0] && (
        <Text size="xs" c="dimmed">
          {t("Databases.OpeningIndex.SpaceEstimate", { size: formatBytes(diskEstimate) })}
        </Text>
      )}
      <Group gap="xs">
        {offersBuild && (
          <Button
            size="xs"
            variant="default"
            loading={busy}
            disabled={!data && !error}
            onClick={() => void act("start")}
          >
            {paused ? t("Databases.OpeningIndex.Resume") : t("Databases.OpeningIndex.Generate")}
          </Button>
        )}
        {active && (
          <Button
            size="xs"
            variant="default"
            disabled={busy || phase === "stopping"}
            onClick={() => void act("pause")}
          >
            {t("Databases.OpeningIndex.Pause")}
          </Button>
        )}
        {(active || paused) && (
          <Button
            size="xs"
            variant="subtle"
            disabled={busy || phase === "stopping"}
            onClick={() => void act("cancel")}
          >
            {t("Databases.OpeningIndex.Cancel")}
          </Button>
        )}
      </Group>
    </Stack>
  );
}
