import { Group, Stack, Text, UnstyledButton } from "@mantine/core";
import { IconChevronDown, IconChevronRight, IconHierarchy } from "@tabler/icons-react";
import { useAtomValue } from "jotai";
import { type ReactNode, useContext, useMemo } from "react";
import { useStore } from "zustand";
import { TreeStateContext } from "@/components/common/TreeStateContext";
import { indexChapter } from "@/features/repertoireExplorer/catalog";
import { openings } from "@/features/repertoireExplorer/openings";
import { explorerPreferences, locationKey } from "@/features/repertoireExplorer/preferences";
import classes from "./LinePanels.module.css";
import type { LineTraining } from "./useLineTraining";

export default function LineScope({
  trainer,
  file,
  chapter,
  name,
  expanded,
  toggle,
  children,
}: {
  trainer: LineTraining;
  file: string;
  chapter: number;
  name?: string;
  expanded: boolean;
  toggle: () => void;
  children?: ReactNode;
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
      <UnstyledButton className={classes.scopeToggle} onClick={toggle} aria-expanded={expanded}>
        <Group gap="xs" wrap="nowrap">
          <IconHierarchy size={16} color="var(--mantine-color-teal-text)" />
          <Stack gap={2} flex={1} miw={0}>
            <Text size="xs" c="teal" fw={600}>
              Repertoire Explorer
            </Text>
            <Text size="xs" truncate title={crumbs.map(({ label }) => label).join(" › ") || name}>
              {crumbs
                .slice(-3)
                .map(({ label }) => label)
                .join(" › ") || "Entire repertoire"}
            </Text>
          </Stack>
          {expanded ? <IconChevronDown size={15} /> : <IconChevronRight size={15} />}
        </Group>
      </UnstyledButton>
      {expanded && children}
      {expanded && crumbs.length > 0 && (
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
      )}
    </Stack>
  );
}
