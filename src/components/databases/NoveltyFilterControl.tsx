import { Alert, Button, Group, Progress, Stack, Text } from "@mantine/core";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import useSWR from "swr";
import { commands, type NoveltyPhase } from "@/bindings";
import { formatBytes, formatNumber } from "@/utils/format";
import { unwrap } from "@/utils/unwrap";

const activePhases: NoveltyPhase[] = ["building", "validating", "stopping"];

export default function NoveltyFilterControl({ file }: { file: string }) {
  const { t } = useTranslation();
  const { data, error, mutate } = useSWR(
    ["novelty-filter", file],
    () => commands.noveltyFilterStatus(file).then(unwrap),
    { refreshInterval: (status) => (status && activePhases.includes(status.phase) ? 750 : 0) },
  );
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string>();
  const phase = data?.phase;
  const active = phase != null && activePhases.includes(phase);
  const paused = phase === "paused";
  const message =
    actionError ?? data?.error ?? (error instanceof Error ? error.message : undefined);
  const percent = data?.total ? Math.min(100, Math.floor((100 * data.processed) / data.total)) : 0;
  const phaseLabels = {
    missing: t("Databases.NoveltyFilter.Missing"),
    building: t("Databases.NoveltyFilter.Building"),
    validating: t("Databases.NoveltyFilter.Validating"),
    stopping: t("Databases.OpeningIndex.Phase.stopping"),
    paused: t("Databases.OpeningIndex.Phase.paused"),
    ready: t("Databases.OpeningIndex.Phase.ready"),
    stale: t("Databases.NoveltyFilter.Stale"),
    failed: t("Databases.NoveltyFilter.Failed"),
  };

  async function act(action: "start" | "pause" | "cancel") {
    setBusy(true);
    setActionError(undefined);
    try {
      unwrap(
        action === "start"
          ? await commands.startNoveltyFilter(file)
          : await commands.stopNoveltyFilter(file, action === "cancel"),
      );
      await mutate();
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Stack gap={5}>
      <Text fw={600} size="sm">
        {t("Databases.NoveltyFilter.Title")}
      </Text>
      {data && (
        <Text size="sm" c="dimmed" role="status">
          {phaseLabels[data.phase]}
          {data.storage_bytes > 0 ? ` · ${formatBytes(data.storage_bytes)}` : ""}
        </Text>
      )}
      {data && (active || paused) && data.total > 0 && (
        <>
          <Progress value={percent} size="sm" aria-label={t("Databases.NoveltyFilter.Title")} />
          <Text size="xs" c="dimmed">
            {t("Databases.OpeningIndex.Processed", {
              pct: percent,
              done: formatNumber(data.processed),
              total: formatNumber(data.total),
            })}
          </Text>
        </>
      )}
      {message && (
        <Alert color="red" p="xs">
          {message}
        </Alert>
      )}
      {phase && phase !== "ready" && (
        <Group gap="xs">
          {!active && (
            <Button size="xs" variant="default" loading={busy} onClick={() => void act("start")}>
              {paused ? t("Databases.OpeningIndex.Resume") : t("Databases.NoveltyFilter.Generate")}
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
          {(active || paused || phase === "failed") && (
            <Button
              size="xs"
              variant="subtle"
              disabled={busy || phase === "stopping"}
              onClick={() => void act("cancel")}
            >
              {t("Databases.NoveltyFilter.Discard")}
            </Button>
          )}
        </Group>
      )}
    </Stack>
  );
}
