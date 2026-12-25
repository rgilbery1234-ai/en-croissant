import { Button, Group, Stack, Text, UnstyledButton } from "@mantine/core";
import { IconHierarchy } from "@tabler/icons-react";
import { useAtomValue } from "jotai";
import { useContext, useMemo } from "react";
import { useStore } from "zustand";
import { TreeStateContext } from "@/components/common/TreeStateContext";
import { indexChapter } from "@/features/repertoireExplorer/catalog";
import { openings } from "@/features/repertoireExplorer/openings";
import { explorerPreferences, locationKey } from "@/features/repertoireExplorer/preferences";
import { displayChapterTitle } from "@/features/repertoireExplorer/hierarchy";
import type { LineTraining } from "./useLineTraining";

export default function LineScope({
  trainer,
  file,
  chapter,
  name,
  openExplorer,
}: {
  trainer: LineTraining;
  file: string;
  chapter: number;
  name?: string;
  openExplorer?: () => void;
}) {
  const store = useContext(TreeStateContext)!;
  const root = useStore(store, (state) => state.root);
  const headers = useStore(store, (state) => state.headers);
  const model = useMemo(() => indexChapter({ root, headers, openings }), [root, headers]);
  const aliases = useAtomValue(explorerPreferences)[file]?.names;
  const path = trainer.selectedBranch ?? [];
  const crumbs = [];
  let lastName = "";
  for (let i = 1; i <= path.length; i++) {
    const entry = model.byPath.get(path.slice(0, i).join(","));
    if (!entry) break;
    const custom = aliases?.[locationKey(chapter, entry.id)]?.trim();
    const label = custom || entry.opening?.name;
    if (label && label !== lastName) {
      const short =
        label.startsWith(lastName + ":") || label.startsWith(lastName + ",")
          ? label.slice(lastName.length + 1).trim()
          : label;
      crumbs.push({ entry, label: short });
      lastName = label;
    } else if (i === path.length)
      crumbs.push({ entry, label: entry.notation.split(" ").at(-1) ?? entry.name });
  }
  return (
    <Stack gap={3}>
      <Group gap={6} wrap="nowrap" justify="space-between">
        <Text size="xs" fw={600} truncate title={name}>
          {name || displayChapterTitle(model)}
        </Text>
        {openExplorer && (
          <Button
            variant="subtle"
            color="teal"
            size="compact-xs"
            leftSection={<IconHierarchy size={14} />}
            onClick={openExplorer}
          >
            Choose branch
          </Button>
        )}
      </Group>
      <Group gap={4} component="nav" aria-label="Line training scope">
        <UnstyledButton fz="xs" c="teal" onClick={() => trainer.selectBranch([], false)}>
          Entire repertoire
        </UnstyledButton>
        {crumbs.slice(-3).map(({ entry, label }) => (
          <Group key={entry.id} gap={4} wrap="nowrap">
            <Text size="xs" c="dimmed" aria-hidden>
              ›
            </Text>
            <UnstyledButton
              fz="xs"
              c="teal"
              onClick={() => trainer.selectBranch(entry.path)}
              title={entry.notation}
            >
              {label}
            </UnstyledButton>
          </Group>
        ))}
      </Group>
    </Stack>
  );
}
