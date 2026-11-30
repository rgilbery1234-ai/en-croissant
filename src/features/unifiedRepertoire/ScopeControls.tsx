import { Alert, Button, MultiSelect, Progress, Select, Stack, Text } from "@mantine/core";
import type { ScopeState } from "./useScope";

export default function ScopeControls({ selection }: { selection: ScopeState }) {
  if (!selection.multi) return null;
  return (
    <Stack gap="xs" p="xs">
      <Text size="xs">{selection.chapterCount.toLocaleString()} chapters in this repertoire</Text>
      <Select
        label="Repertoire scope"
        size="xs"
        allowDeselect={false}
        value={selection.scope}
        data={[
          { value: "chapter", label: "Current chapter" },
          { value: "selected", label: "Selected chapters" },
          { value: "entire", label: "Entire repertoire" },
          { value: "position", label: "All lines from current position" },
        ]}
        onChange={(value) => {
          if (
            value === "chapter" ||
            value === "selected" ||
            value === "entire" ||
            value === "position"
          )
            selection.setScope(value);
        }}
      />
      {selection.other && (
        <Select
          label="Repertoire colour"
          size="xs"
          allowDeselect={false}
          value={selection.color}
          data={[
            { value: "white", label: "White" },
            { value: "black", label: "Black" },
          ]}
          onChange={(value) => {
            if (value === "white" || value === "black") selection.setColor(value);
          }}
        />
      )}
      {selection.scope === "selected" && selection.chapters && (
        <MultiSelect
          searchable
          size="xs"
          label="Chapters"
          limit={50}
          value={selection.selected}
          data={selection.chapters.map(({ ordinal, title }) => ({
            value: String(ordinal),
            label: `${ordinal + 1}. ${title}`,
          }))}
          onChange={selection.setSelected}
        />
      )}
      {selection.other && !selection.chapters && !selection.error && (
        <>
          <Text size="xs">
            Indexing chapters {selection.progress} / {selection.chapterCount}
          </Text>
          <Progress value={(selection.progress * 100) / selection.chapterCount} />
        </>
      )}
      {selection.error && selection.other && (
        <Alert color="red">
          {selection.error}
          <Button size="compact-xs" variant="light" onClick={selection.loadAgain}>
            Retry
          </Button>
        </Alert>
      )}
      {selection.index && (
        <Text size="xs">
          {selection.eligible?.length ?? 0} eligible chapters ·{" "}
          {selection.index.positions.size.toLocaleString()} unique positions
        </Text>
      )}
    </Stack>
  );
}
