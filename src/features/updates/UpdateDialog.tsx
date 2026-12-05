import { Alert, Button, Group, Modal, Progress, Stack, Text } from "@mantine/core";
import { useAtomValue } from "jotai";
import {
  checkForUpdate,
  downloadUpdate,
  installUpdate,
  remindLater,
  skipUpdate,
  updateStateAtom,
} from "./updater";

export default function UpdateDialog() {
  const { open, status, installed, version, date, notes, received, total, message } =
    useAtomValue(updateStateAtom);
  return (
    <Modal
      opened={open}
      onClose={remindLater}
      title="Chessora updates"
      centered
      withCloseButton={status !== "installing"}
    >
      <Stack gap="sm">
        {installed && <Text size="sm">Installed version: {installed}</Text>}
        {version && <Text size="sm">Latest available version: {version}</Text>}
        {date && <Text size="sm">Release date: {new Date(date).toLocaleDateString()}</Text>}
        {total && <Text size="sm">Download size: {(total / 1048576).toFixed(1)} MB</Text>}
        {status === "checking" && <Text>Checking for updates…</Text>}
        {status === "latest" && <Text>You are running the latest version of Chessora.</Text>}
        {notes && (
          <Text
            size="sm"
            style={{
              whiteSpace: "pre-wrap",
              overflowWrap: "anywhere",
              maxHeight: "28vh",
              overflowY: "auto",
            }}
          >
            {notes}
          </Text>
        )}
        {status === "downloading" && (
          <>
            <Text size="sm">
              Downloading and verifying… {((received ?? 0) / 1048576).toFixed(1)} MB
            </Text>
            <Progress
              value={total ? Math.min(100, ((received ?? 0) / total) * 100) : 100}
              animated={!total}
            />
          </>
        )}
        {status === "ready" && (
          <Text size="sm">Download verified. Chessora is ready to install the update.</Text>
        )}
        {status === "installing" && <Text>Installing and restarting Chessora…</Text>}
        {message && (
          <Alert color="orange" role="status">
            {message}
          </Alert>
        )}
        <Group gap="xs">
          {status === "available" && (
            <Button onClick={() => void downloadUpdate()}>Download and install</Button>
          )}
          {status === "ready" && (
            <Button onClick={() => void installUpdate()}>Install and restart</Button>
          )}
          {(status === "available" || status === "ready") && (
            <Button variant="subtle" onClick={() => void skipUpdate()}>
              Skip this version
            </Button>
          )}
          {(status === "available" || status === "ready" || status === "downloading") && (
            <Button variant="subtle" onClick={remindLater}>
              Remind me later
            </Button>
          )}
          {status === "error" && <Button onClick={() => void checkForUpdate()}>Try again</Button>}
        </Group>
      </Stack>
    </Modal>
  );
}
