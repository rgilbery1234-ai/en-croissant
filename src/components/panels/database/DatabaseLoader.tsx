import { Progress, Stack, Text } from "@mantine/core";
import { listen } from "@tauri-apps/api/event";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

type ProgressPayload = {
  id: string;
  file: string;
  phase: "indexing" | "searching";
  processed: number;
  total: number;
  progress: number;
};

function DatabaseLoader({
  isLoading,
  tab,
  file,
}: {
  isLoading: boolean;
  tab: string;
  file?: string | null;
}) {
  const { t } = useTranslation();
  const [progress, setProgress] = useState<ProgressPayload>();
  useEffect(() => {
    setProgress(undefined);
    if (!isLoading || !file) return;

    let active = true;
    const subscription = listen<ProgressPayload>("search_progress", ({ payload }) => {
      if (active && payload.file === file && (payload.phase === "indexing" || payload.id === tab)) {
        setProgress(payload);
      }
    });
    return () => {
      active = false;
      void subscription.then(
        (unlisten) => unlisten(),
        () => {},
      );
    };
  }, [file, isLoading, tab]);

  if (!isLoading) return null;
  const counts = {
    processed: progress?.processed.toLocaleString(),
    total: progress?.total.toLocaleString(),
  };
  const label = progress
    ? progress.phase === "indexing"
      ? t("Board.Database.IndexingProgress", {
          ...counts,
          defaultValue: "Indexing reference database ({{processed}} / {{total}} games)",
        })
      : t("Board.Database.SearchProgress", {
          ...counts,
          defaultValue: "Searching reference database ({{processed}} / {{total}} games)",
        })
    : undefined;

  return (
    <Stack gap={4} mt="xs">
      {label && (
        <Text size="xs" c="dimmed">
          {label}
        </Text>
      )}
      <Progress
        animated={!progress}
        value={progress?.progress ?? 100}
        size="xs"
        aria-label={label}
      />
    </Stack>
  );
}

export default DatabaseLoader;
