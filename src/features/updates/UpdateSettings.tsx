import { Button, Stack, Switch, Text } from "@mantine/core";
import { useAtom } from "jotai";
import { channel, checkForUpdate, updatePreferencesAtom } from "./updater";

export default function UpdateSettings() {
  const [prefs, setPrefs] = useAtom(updatePreferencesAtom);
  return (
    <Stack gap="md">
      <Text fw={500}>Updates</Text>
      <Text size="sm">
        Release channel:{" "}
        {channel === "stable"
          ? "Stable"
          : channel === "test"
            ? "Isolated test"
            : "Disabled in this build"}
      </Text>
      <Switch
        disabled={!channel}
        label="Automatically check for updates"
        checked={prefs.automatic}
        onChange={(e) => setPrefs({ ...prefs, automatic: e.currentTarget.checked })}
      />
      <Switch
        disabled={!channel}
        label="Notify when updates are available"
        checked={prefs.notify}
        onChange={(e) => setPrefs({ ...prefs, notify: e.currentTarget.checked })}
      />
      <Switch
        disabled={!channel}
        label="Automatically download updates"
        checked={prefs.download}
        onChange={(e) => setPrefs({ ...prefs, download: e.currentTarget.checked })}
      />
      <Button disabled={!channel} w="fit-content" onClick={() => void checkForUpdate()}>
        Check for updates now
      </Button>
    </Stack>
  );
}
