import { Paper, Portal, ScrollArea, SegmentedControl, Stack, Tabs, Text } from "@mantine/core";
import { useHotkeys, useToggle } from "@mantine/hooks";
import {
  IconDatabase,
  IconInfoCircle,
  IconNotes,
  IconTargetArrow,
  IconZoomCheck,
} from "@tabler/icons-react";
import { useLoaderData } from "@tanstack/react-router";
import { writeTextFile } from "@tauri-apps/plugin-fs";
import type { Piece } from "chessops";
import { useAtom, useAtomValue } from "jotai";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import {
  allEnabledAtom,
  autoSaveAtom,
  currentAnalysisTabAtom,
  currentPracticeTabAtom,
  currentReportModalOpenAtom,
  currentTabAtom,
  currentTabSelectedAtom,
  enableAllAtom,
  practiceStateAtom,
} from "@/state/atoms";
import LineTrainingBoard from "@/features/lineTraining/LineTrainingBoard";
import LineTrainingPanel, { variation } from "@/features/lineTraining/LineTrainingPanel";
import { TrainFromHereContext, useLineTraining } from "@/features/lineTraining/useLineTraining";
import { keyMapAtom } from "@/state/keybinds";
import { defaultPGN } from "@/utils/chess";
import { getTabFile, getTabGameNumber, saveToFile } from "@/utils/tabs";
import DetachedEval from "../common/DetachedEval";
import GameNotation from "../common/GameNotation";
import MoveControls from "../common/MoveControls";
import { TreeStateContext } from "../common/TreeStateContext";
import AnalysisPanel from "../panels/analysis/AnalysisPanel";
import AnnotationPanel from "../panels/annotation/AnnotationPanel";
import DatabasePanel from "../panels/database/DatabasePanel";
import InfoPanel from "../panels/info/InfoPanel";
import PracticePanel from "../panels/practice/PracticePanel";
import Board from "./Board";
import BoardControls from "./BoardControls";
import EditingCard from "./EditingCard";
import EvalListener from "./EvalListener";

function BoardAnalysis() {
  const { t } = useTranslation();

  const [editingMode, toggleEditingMode] = useToggle();
  const [selectedPiece, setSelectedPiece] = useState<Piece | null>(null);
  const [currentTab, setCurrentTab] = useAtom(currentTabAtom);
  const tabFile = getTabFile(currentTab);
  const hasPersistentOrigin = currentTab?.gameOrigin.kind !== "none";
  const autoSave = useAtomValue(autoSaveAtom);
  const { documentDir } = useLoaderData({ from: "/" });
  const boardRef = useRef(null);

  const store = useContext(TreeStateContext)!;

  const root = useStore(store, (s) => s.root);
  const position = useStore(store, (s) => s.position);
  const headers = useStore(store, (s) => s.headers);
  const dirty = useStore(store, (s) => s.dirty);

  const reset = useStore(store, (s) => s.reset);
  const clearShapes = useStore(store, (s) => s.clearShapes);
  const setAnnotation = useStore(store, (s) => s.setAnnotation);

  const saveFile = useCallback(async () => {
    saveToFile({
      dir: documentDir,
      setCurrentTab,
      tab: currentTab,
      store,
    });
  }, [setCurrentTab, currentTab, documentDir, store]);
  const userSaveFile = useCallback(async () => {
    saveToFile({
      dir: documentDir,
      setCurrentTab,
      tab: currentTab,
      store,
      isUserSave: true,
    });
  }, [setCurrentTab, currentTab, documentDir, store]);
  useEffect(() => {
    if (hasPersistentOrigin && autoSave && dirty) {
      saveFile();
    }
  }, [hasPersistentOrigin, saveFile, autoSave, dirty]);

  const addGame = useCallback(() => {
    if (!tabFile) return;
    setCurrentTab((prev) => {
      if (prev.gameOrigin.kind !== "file" && prev.gameOrigin.kind !== "temp_file") {
        return prev;
      }
      return {
        ...prev,
        gameOrigin: {
          ...prev.gameOrigin,
          gameNumber: prev.gameOrigin.file.numGames,
          file: {
            ...prev.gameOrigin.file,
            numGames: prev.gameOrigin.file.numGames + 1,
          },
        },
      };
    });
    reset();
    writeTextFile(tabFile.path, `\n\n${defaultPGN()}\n\n`, {
      append: true,
    });
  }, [setCurrentTab, reset, tabFile]);

  const [, enable] = useAtom(enableAllAtom);
  const allEnabled = useAtomValue(allEnabledAtom);

  const keyMap = useAtomValue(keyMapAtom);

  const [, setAnalysisTab] = useAtom(currentAnalysisTabAtom);
  const [currentTabSelected, setCurrentTabSelected] = useAtom(currentTabSelectedAtom);
  const [, setReportModalOpen] = useAtom(currentReportModalOpenAtom);
  const practiceTabSelected = useAtomValue(currentPracticeTabAtom);
  const isRepertoire = tabFile?.metadata.type === "repertoire";
  const training = useLineTraining(
    root,
    JSON.stringify([tabFile?.path, getTabGameNumber(currentTab)]),
    isRepertoire && currentTabSelected === "practice" && !editingMode,
    headers.orientation ?? "white",
  );
  const { setSelectedPath, selectLine } = training;
  const trainFromHere = useCallback(
    (path: number[]) => {
      setSelectedPath(path);
      selectLine();
      setCurrentTabSelected("practice");
    },
    [setSelectedPath, selectLine, setCurrentTabSelected],
  );
  const lineActive = training.active;
  const practicing =
    training.mode === "position" &&
    currentTabSelected === "practice" &&
    practiceTabSelected === "train";
  const practiceState = useAtomValue(practiceStateAtom);
  const isPracticeRating = practicing && practiceState.phase === "correct";

  const setPracticePath = useStore(store, (s) => s.setPracticePath);
  useEffect(() => {
    if (!practicing) {
      setPracticePath(null);
    }
  }, [practicing, setPracticePath]);

  useHotkeys([
    [keyMap.SAVE_FILE.keys, () => !lineActive && userSaveFile()],
    [keyMap.CLEAR_SHAPES.keys, () => !lineActive && clearShapes()],
  ]);
  useHotkeys([
    [
      keyMap.ANNOTATION_BRILLIANT.keys,
      () => !lineActive && !isPracticeRating && setAnnotation("!!"),
    ],
    [keyMap.ANNOTATION_GOOD.keys, () => !lineActive && !isPracticeRating && setAnnotation("!")],
    [
      keyMap.ANNOTATION_INTERESTING.keys,
      () => !lineActive && !isPracticeRating && setAnnotation("!?"),
    ],
    [keyMap.ANNOTATION_DUBIOUS.keys, () => !lineActive && !isPracticeRating && setAnnotation("?!")],
    [keyMap.ANNOTATION_MISTAKE.keys, () => !lineActive && !isPracticeRating && setAnnotation("?")],
    [keyMap.ANNOTATION_BLUNDER.keys, () => !lineActive && !isPracticeRating && setAnnotation("??")],
    [
      keyMap.PRACTICE_TAB.keys,
      () => {
        isRepertoire && setCurrentTabSelected("practice");
      },
    ],
    [keyMap.ANALYSIS_TAB.keys, () => !lineActive && setCurrentTabSelected("analysis")],
    [
      keyMap.GENERATE_REPORT.keys,
      (e) => {
        if (lineActive) return;
        setCurrentTabSelected("analysis");
        setAnalysisTab("report");
        setReportModalOpen(true);
        e.preventDefault();
      },
    ],
    [keyMap.DATABASE_TAB.keys, () => !lineActive && setCurrentTabSelected("database")],
    [keyMap.ANNOTATE_TAB.keys, () => !lineActive && setCurrentTabSelected("annotate")],
    [keyMap.INFO_TAB.keys, () => !lineActive && setCurrentTabSelected("info")],
    [
      keyMap.TOGGLE_ALL_ENGINES.keys,
      (e) => {
        if (lineActive) return;
        enable(!allEnabled);
        e.preventDefault();
      },
    ],
  ]);

  return (
    <>
      {!lineActive && <EvalListener />}
      <Portal target="#left" style={{ height: "100%" }}>
        {lineActive && training.session ? (
          <LineTrainingBoard
            session={training.session}
            headers={headers}
            boardRef={boardRef}
            submit={(input) => training.send({ type: "move", input })}
          />
        ) : (
          <Board
            practicing={practicing}
            editingMode={editingMode}
            boardRef={boardRef}
            selectedPiece={selectedPiece}
          />
        )}
      </Portal>
      <Portal target="#topRight" style={{ height: "100%" }}>
        <Paper
          withBorder
          style={{
            height: "100%",
          }}
          pos="relative"
        >
          <Tabs
            w="100%"
            h="100%"
            value={currentTabSelected}
            onChange={(v) => {
              if (!lineActive) setCurrentTabSelected(v || "info");
            }}
            keepMounted={false}
            activateTabWithKeyboard={false}
            style={{
              display: "flex",
              flexDirection: "column",
            }}
            styles={{
              tabLabel: {
                flex: 0,
              },
              tab: {
                display: "flex",
                justifyContent: "center",
                gap: "0.3rem",
              },
            }}
          >
            <Tabs.List grow>
              {isRepertoire && (
                <Tabs.Tab value="practice" leftSection={<IconTargetArrow size="1rem" />}>
                  {t("Board.Tabs.Practice")}
                </Tabs.Tab>
              )}
              <Tabs.Tab
                value="analysis"
                disabled={lineActive}
                leftSection={<IconZoomCheck size="1rem" />}
              >
                {t("Board.Tabs.Analysis")}
              </Tabs.Tab>
              <Tabs.Tab
                value="database"
                disabled={lineActive}
                leftSection={<IconDatabase size="1rem" />}
              >
                {t("Board.Tabs.Database")}
              </Tabs.Tab>
              <Tabs.Tab
                value="annotate"
                disabled={lineActive}
                leftSection={<IconNotes size="1rem" />}
              >
                {t("Board.Tabs.Annotate")}
              </Tabs.Tab>
              <Tabs.Tab
                value="info"
                disabled={lineActive}
                leftSection={<IconInfoCircle size="1rem" />}
              >
                {t("Board.Tabs.Info")}
              </Tabs.Tab>
            </Tabs.List>
            {isRepertoire && (
              <Tabs.Panel value="practice" flex={1} style={{ overflowY: "hidden" }}>
                <Stack h="100%" gap={0}>
                  <SegmentedControl
                    size="xs"
                    styles={{ label: { whiteSpace: "normal" } }}
                    value={training.mode}
                    disabled={lineActive || practiceState.phase !== "idle"}
                    data={[
                      { value: "position", label: "Position Training" },
                      { value: "line", label: "Line Training" },
                    ]}
                    onChange={(value) => {
                      if (value === "line") training.selectLine();
                      else training.setMode("position");
                    }}
                  />
                  {training.mode === "line" ? (
                    <ScrollArea flex={1} mih={0} type="auto">
                      <LineTrainingPanel
                        training={training}
                        position={position}
                        canStart={!editingMode}
                      />
                    </ScrollArea>
                  ) : (
                    <div style={{ flex: 1, minHeight: 0, overflow: "hidden" }}>
                      <PracticePanel />
                    </div>
                  )}
                </Stack>
              </Tabs.Panel>
            )}
            <Tabs.Panel value="info" flex={1} style={{ overflowY: "hidden" }}>
              <InfoPanel addGame={addGame} />
            </Tabs.Panel>
            <Tabs.Panel value="database" flex={1} style={{ overflowY: "hidden" }}>
              <DatabasePanel />
            </Tabs.Panel>
            <Tabs.Panel value="annotate" flex={1} style={{ overflowY: "hidden" }}>
              <AnnotationPanel />
            </Tabs.Panel>
            <Tabs.Panel value="analysis" flex={1} style={{ overflowY: "hidden" }}>
              <AnalysisPanel />
            </Tabs.Panel>
          </Tabs>
        </Paper>
      </Portal>
      <Portal target="#bottomRight" style={{ height: "100%" }}>
        {lineActive && training.session ? (
          <ScrollArea h="100%" p="sm">
            <Text size="sm" fw={600}>
              Played variation
            </Text>
            <Text size="sm">{variation(training.session.line.moves) || "No moves played yet"}</Text>
          </ScrollArea>
        ) : editingMode ? (
          <EditingCard
            boardRef={boardRef}
            setEditingMode={toggleEditingMode}
            selectedPiece={selectedPiece}
            setSelectedPiece={setSelectedPiece}
          />
        ) : (
          <Stack h="100%" gap="xs">
            <DetachedEval />
            <TrainFromHereContext.Provider
              value={isRepertoire && practiceState.phase === "idle" ? trainFromHere : null}
            >
              <GameNotation
                topBar
                controls={
                  <BoardControls
                    editingMode={editingMode}
                    toggleEditingMode={toggleEditingMode}
                    dirty={dirty}
                    saveFile={userSaveFile}
                  />
                }
              />
            </TrainFromHereContext.Provider>
            <MoveControls />
          </Stack>
        )}
      </Portal>
    </>
  );
}

export default BoardAnalysis;
