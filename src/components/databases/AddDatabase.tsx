import {
  Alert,
  Box,
  Button,
  Center,
  Divider,
  Group,
  Loader,
  Modal,
  Paper,
  ScrollArea,
  SimpleGrid,
  Stack,
  Tabs,
  Text,
  TextInput,
} from "@mantine/core";
import { useForm } from "@mantine/form";
import { IconAlertCircle } from "@tabler/icons-react";
import { basename, resolve } from "@tauri-apps/api/path";
import { exists } from "@tauri-apps/plugin-fs";
import { notifications } from "@mantine/notifications";
import { useProgress } from "@/hooks/useProgress";
import { open } from "@tauri-apps/plugin-dialog";
import { useAtom, useSetAtom } from "jotai";
import { type Dispatch, type SetStateAction, useState } from "react";
import { useTranslation } from "react-i18next";
import type { KeyedMutator } from "swr";
import { commands, type DatabaseInfo } from "@/bindings";
import { databaseConversionStateAtom, storedDatabasesDirAtom } from "@/state/atoms";
import { getDatabases, type SuccessDatabaseInfo, useDefaultDatabases } from "@/utils/db";
import { capitalize, formatBytes, formatNumber } from "@/utils/format";
import { unwrap } from "@/utils/unwrap";
import FileInput from "../common/FileInput";

interface AddDatabaseFormValues {
  title: string;
  description: string;
  files: string[];
  filename: string;
}

function AddDatabase({
  databases,
  opened,
  setOpened,
  setLoading,
  disableLocalConversion,
  setDatabases,
}: {
  databases: DatabaseInfo[];
  opened: boolean;
  setOpened: (opened: boolean) => void;
  setLoading: Dispatch<SetStateAction<boolean>>;
  disableLocalConversion: boolean;
  setDatabases: KeyedMutator<DatabaseInfo[]>;
}) {
  const { t } = useTranslation();
  const [databaseDir] = useAtom(storedDatabasesDirAtom);
  const setConversionState = useSetAtom(databaseConversionStateAtom);

  const { defaultDatabases, error, isLoading } = useDefaultDatabases(opened);

  async function convertDB(paths: string[], title: string, description?: string) {
    if (paths.length === 0) return;
    if (!validDatabaseName(title)) {
      notifications.show({
        color: "red",
        message: "Enter a database name without path separators or reserved characters.",
      });
      return false;
    }
    const dbPath = await resolve(databaseDir, `${title}.db3`);
    if (await exists(dbPath)) {
      notifications.show({
        color: "red",
        message: "A file with that name already exists. Choose a new name.",
      });
      return false;
    }
    setLoading(true);
    const sourceFileName = await basename(paths[0]);
    setConversionState((prev) => ({
      ...prev,
      inProgress: true,
      targetDatabasePath: dbPath,
      targetDatabaseTitle: title,
      sourceFileName,
    }));
    try {
      unwrap(
        await commands.installReferenceDatabase(
          "local-db-import",
          paths[0],
          paths.slice(1),
          description ?? null,
          false,
          dbPath,
          title,
        ),
      );
      await setDatabases(await getDatabases());
      return true;
    } catch (error) {
      notifications.show({ color: "red", title: "Database import failed", message: String(error) });
      return false;
    } finally {
      setLoading(false);
      setConversionState((prev) => ({
        ...prev,
        inProgress: false,
        totalGames: 0,
        elapsedSeconds: 0,
        targetDatabasePath: null,
        targetDatabaseTitle: null,
        sourceFileName: null,
      }));
    }
  }

  const form = useForm<AddDatabaseFormValues>({
    initialValues: {
      title: "",
      description: "",
      files: [],
      filename: "",
    },

    validate: {
      title: (value) => {
        if (!value) return t("Common.RequireName");
        if (databases.find((e) => e.type === "success" && e.title === value))
          return t("Common.NameAlreadyUsed");
      },
      files: (value) => {
        if (value.length === 0) return t("Common.RequirePath");
      },
    },
  });

  return (
    <Modal
      opened={opened}
      onClose={() => setOpened(false)}
      title={t("Databases.Add.Title")}
      size="80%"
    >
      <Tabs defaultValue="web">
        <Tabs.List>
          <Tabs.Tab value="web">{t("Databases.Add.Web")}</Tabs.Tab>
          <Tabs.Tab value="local">{t("Common.Local")}</Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="web" pt="xs">
          {isLoading && (
            <Center>
              <Loader />
            </Center>
          )}
          <ScrollArea.Autosize h={500} offsetScrollbars>
            <SimpleGrid cols={{ base: 1, sm: 2, lg: 3 }} spacing="sm">
              {defaultDatabases?.map((db, i) => (
                <DatabaseCard
                  database={db}
                  databaseId={i}
                  key={i}
                  setDatabases={setDatabases}
                  initInstalled={databases.some(
                    (e) => e.type === "success" && e.title === db.title,
                  )}
                />
              ))}
              {error && (
                <Alert icon={<IconAlertCircle size="1rem" />} title="Error" color="red">
                  {"Failed to fetch the database's info from the server."}
                </Alert>
              )}
            </SimpleGrid>
          </ScrollArea.Autosize>
        </Tabs.Panel>
        <Tabs.Panel value="local" pt="xs">
          <form
            onSubmit={form.onSubmit(async (values) => {
              if (disableLocalConversion) return;
              if (await convertDB(values.files, values.title, values.description)) setOpened(false);
            })}
          >
            <TextInput label={t("Common.Name")} withAsterisk {...form.getInputProps("title")} />

            <TextInput label={t("Common.Description")} {...form.getInputProps("description")} />

            <FileInput
              label="Chess database or PGN"
              description="Select a DuckDB, SQLite, or PGN file."
              onClick={async () => {
                const selected = await open({
                  multiple: true,
                  filters: [
                    {
                      name: "Chess database or PGN",
                      extensions: [
                        "pgn",
                        "zst",
                        "bz2",
                        "zip",
                        "db3",
                        "sqlite",
                        "sqlite3",
                        "duckdb",
                      ],
                    },
                  ],
                });
                if (!selected) return;

                const selectedFiles = Array.isArray(selected) ? selected : [selected];
                form.setFieldValue("files", selectedFiles);

                const filenames = await Promise.all(selectedFiles.map((file) => basename(file)));
                const firstFilename = filenames[0];
                if (firstFilename) {
                  const displayName =
                    filenames.length > 1
                      ? `${firstFilename} (+${filenames.length - 1})`
                      : firstFilename;
                  form.setFieldValue("filename", displayName);
                  if (!form.values.title) {
                    form.setFieldValue(
                      "title",
                      capitalize(
                        firstFilename
                          .replaceAll(/[_-]/g, " ")
                          .replace(/\.(pgn(?:\.(?:zst|bz2))?|zip|duckdb|db3|sqlite3?)$/i, ""),
                      ),
                    );
                  }
                }
              }}
              filename={form.values.filename ?? null}
              error={form.errors.files}
            />

            <Button fullWidth mt="xl" type="submit" disabled={disableLocalConversion}>
              {t("Databases.Add.Convert")}
            </Button>
          </form>
        </Tabs.Panel>
      </Tabs>
    </Modal>
  );
}

function validDatabaseName(title: string) {
  return (
    Boolean(title.trim()) &&
    !/[\\/:*?"<>|]/.test(title) &&
    !/[. ]$/.test(title) &&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(title)
  );
}

function DatabaseCard({
  setDatabases,
  database,
  databaseId,
  initInstalled,
}: {
  setDatabases: KeyedMutator<DatabaseInfo[]>;
  database: SuccessDatabaseInfo;
  databaseId: number;
  initInstalled: boolean;
}) {
  const { t } = useTranslation();
  const [databaseDir] = useAtom(storedDatabasesDirAtom);
  const [operation, setOperation] = useAtom(databaseConversionStateAtom);

  const [inProgress, setInProgress] = useState<boolean>(false);
  const [failure, setFailure] = useState<string>();
  const progressId = `db_${databaseId}`;
  const { clear, progress } = useProgress(progressId);
  const converts = database.downloadLink?.split(/[?#]/)[0].toLowerCase().endsWith(".duckdb");

  async function downloadDatabase(url: string, name: string) {
    if (!validDatabaseName(name) || operation.inProgress) return;
    setOperation((previous) => ({ ...previous, inProgress: true, targetDatabaseTitle: name }));
    setInProgress(true);
    setFailure(undefined);
    clear();
    try {
      const path = await resolve(databaseDir, `${name}.db3`);
      unwrap(
        await commands.installReferenceDatabase(progressId, url, null, null, true, path, name),
      );
      await setDatabases(await getDatabases());
    } catch (error) {
      clear();
      setFailure(String(error));
    } finally {
      setInProgress(false);
      setOperation((previous) => ({ ...previous, inProgress: false, targetDatabaseTitle: null }));
    }
  }

  return (
    <Paper withBorder radius="md" p={0} key={database.title}>
      <Group wrap="nowrap" gap={0} grow>
        <Box p="md" flex={1}>
          <Text tt="uppercase" c="dimmed" fw={700} size="xs">
            DATABASE
          </Text>
          <Text fw="bold" mb="xs">
            {database.title}
          </Text>

          <Text size="xs" c="dimmed">
            {database.description}
          </Text>
          <Divider />
          <Group wrap="nowrap" grow my="md">
            <Stack gap={0} align="center">
              <Text tt="uppercase" c="dimmed" fw={700} size="xs">
                {t("Common.Size")}
              </Text>
              <Text size="xs">{formatBytes(database.storage_size ?? 0)}</Text>
            </Stack>
            <Stack gap={0} align="center">
              <Text tt="uppercase" c="dimmed" fw={700} size="xs">
                {t("Databases.Card.Games")}
              </Text>
              <Text size="xs">{formatNumber(database.game_count)}</Text>
            </Stack>
            <Stack gap={0} align="center">
              <Text tt="uppercase" c="dimmed" fw={700} size="xs">
                {t("Databases.Card.Players")}
              </Text>
              <Text size="xs">{formatNumber(database.player_count)}</Text>
            </Stack>
          </Group>
          {converts && !initInstalled && (
            <Text size="xs" c="dimmed">
              Converts to SQLite after download. Large databases require additional disk space.
            </Text>
          )}
          {failure && <Alert color="red">{failure}</Alert>}
          <Button
            fullWidth
            loading={inProgress}
            disabled={initInstalled || operation.inProgress}
            onClick={() => void downloadDatabase(database.downloadLink!, database.title!)}
          >
            {initInstalled
              ? t("Common.Installed")
              : inProgress
                ? progress === 100
                  ? "Converting and validating database"
                  : `${t("Common.Downloading")} ${Math.floor(progress)}%`
                : t("Common.Install")}
          </Button>
        </Box>
      </Group>
    </Paper>
  );
}

export default AddDatabase;
