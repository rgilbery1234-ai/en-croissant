import { Button, Group, Modal, Stack, Text } from "@mantine/core";
import { useLoaderData } from "@tanstack/react-router";
import { useAtom } from "jotai";
import { useContext, useState } from "react";
import { currentTabAtom } from "@/state/atoms";
import { saveToFile } from "@/utils/tabs";
import { TreeStateContext } from "../common/TreeStateContext";

function ConfirmChangesModal({
  opened,
  toggle,
  closeTab,
}: {
  opened: boolean;
  toggle: () => void;
  closeTab: () => void;
}) {
  const [currentTab, setCurrentTab] = useAtom(currentTabAtom);
  const store = useContext(TreeStateContext)!;
  const { documentDir } = useLoaderData({ from: "/" });

  const [saving, setSaving] = useState(false);

  function save() {
    return saveToFile({
      dir: documentDir,
      setCurrentTab,
      tab: currentTab,
      store,
      isUserSave: true,
    });
  }

  return (
    <Modal
      withCloseButton={false}
      opened={opened}
      onClose={() => {
        if (!saving) toggle();
      }}
    >
      <Stack>
        <div>
          <Text fz="lg" fw="bold" mb={10}>
            Unsaved Changes
          </Text>
          <Text>You have unsaved changes. Do you want to save them before closing?</Text>
        </div>

        <Group justify="right">
          <Button
            variant="default"
            disabled={saving}
            onClick={() => {
              closeTab();
              toggle();
            }}
          >
            Close Without Saving
          </Button>
          <Button
            loading={saving}
            onClick={async () => {
              if (saving) return;
              setSaving(true);
              try {
                if (await save()) {
                  closeTab();
                  toggle();
                }
              } finally {
                setSaving(false);
              }
            }}
          >
            Save and Close
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

export default ConfirmChangesModal;
