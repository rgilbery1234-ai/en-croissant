import { Paper, Portal, Stack, Tabs, Text } from "@mantine/core";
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
import { useAtom, useAtomValue, useStore as useJotaiStore } from "jotai";
import { lazy, Suspense, useCallback, useContext, useEffect, useRef, useState } from "react";
import { useHotkeys as useKeyboardShortcut } from "react-hotkeys-hook";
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
import { keyMapAtom } from "@/state/keybinds";
import { defaultPGN } from "@/utils/chess";
import type { FileMetadata } from "@/components/files/file";
import type { Line } from "@/features/lineTraining/lines";
import { deckKey } from "@/features/lineTraining/storage";
import type { ExplorerAction } from "@/features/repertoireExplorer/Explorer";
import { readChapter } from "@/features/repertoireExplorer/sources";
import type { TreeState } from "@/utils/treeReducer";
import { useLineTraining } from "@/features/lineTraining/useLineTraining";
import { LineNotation } from "@/features/lineTraining/LinePanels";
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

const Explorer = lazy(() => import("@/features/repertoireExplorer/Explorer"));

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
  const [practiceTabSelected, setPracticeTabSelected] = useAtom(currentPracticeTabAtom);
  const isRepertoire = tabFile?.metadata.type === "repertoire";
  const practicing = currentTabSelected === "practice" && practiceTabSelected === "train";
  const practiceState = useAtomValue(practiceStateAtom);
  const [showExplorer, setShowExplorer] = useState(false);
  const [explorerOpen, setExplorerOpen] = useState(false);
  const [branchRequest, setBranchRequest] = useState<{
    scope: string;
    lines: Line[];
    dueOnly: boolean;
    path: number[];
    selectOnly: boolean;
    lineOnly: boolean;
  }>();
  const atomStore = useJotaiStore();
  const chapter = getTabGameNumber(currentTab);
  const trainer = useLineTraining(
    !!isRepertoire && practicing && !editingMode && practiceState.phase === "idle",
    tabFile?.path ?? "",
    chapter,
  );
  useEffect(() => {
    if (!branchRequest || !practicing) return;
    if (trainer.scope !== branchRequest.scope || trainer.error || practiceState.phase !== "idle") {
      setBranchRequest(undefined);
      return;
    }
    if (!trainer.deck) return;
    trainer.selectBranch(branchRequest.path);
    trainer.selectStats(true);
    if (!branchRequest.selectOnly) trainer.start(true, undefined, branchRequest);
    setBranchRequest(undefined);
  }, [branchRequest, practicing, trainer, practiceState.phase]);

  const canExplore =
    !!isRepertoire && !editingMode && practiceState.phase === "idle" && !trainer.session;
  const inlineExplorer = canExplore && practicing && trainer.lineStatsSelected;
  const lineSessionActive = Boolean(trainer.session);
  useEffect(() => {
    if (lineSessionActive) setExplorerOpen(false);
  }, [lineSessionActive]);
  const [focusExplorer, setFocusExplorer] = useState(false);
  function openExplorer(focus = false) {
    trainer.showViewer(false);
    setFocusExplorer(focus);
    if (inlineExplorer) setExplorerOpen(true);
    else setShowExplorer(true);
  }
  useKeyboardShortcut(
    "mod+f",
    (event) => {
      if (document.activeElement?.closest('[role="dialog"]')) return;
      event.preventDefault();
      openExplorer(true);
    },
    {
      enabled:
        canExplore &&
        (!(inlineExplorer ? explorerOpen : showExplorer) || trainer.viewer) &&
        !Object.values(keyMap).some((key) => /(?:ctrl|meta|cmd|mod)\+f\b/i.test(key.keys)),
    },
  );
  async function activate(
    action: ExplorerAction,
    file: FileMetadata,
    page: number,
    signal: AbortSignal,
    prepare: (tree: TreeState) => { path: number[]; lines: Line[] },
  ) {
    if (!canExplore || !currentTab) return;
    const changingChapter = file.path !== tabFile?.path || chapter !== page;
    if (changingChapter && store.getState().dirty)
      throw new Error("Save the current chapter before opening another one.");
    const next = changingChapter ? await readChapter(file.path, page) : store.getState();
    signal.throwIfAborted();
    const originalTab = atomStore.get(currentTabAtom);
    if (
      originalTab?.value !== currentTab.value ||
      getTabGameNumber(originalTab) !== chapter ||
      getTabFile(originalTab)?.path !== tabFile?.path ||
      atomStore.get(practiceStateAtom).phase !== "idle" ||
      (changingChapter && store.getState().dirty)
    ) {
      throw new Error("The workspace changed. Select the variation again.");
    }
    const { path, lines } = prepare(next);
    if (action !== "study" && !lines.length)
      throw new Error("This branch has no eligible training lines.");
    if (changingChapter) {
      store.getState().setState({ ...next, position: path });
      setCurrentTab((tab) =>
        tab.gameOrigin.kind === "file" || tab.gameOrigin.kind === "temp_file"
          ? {
              ...tab,
              name: file.path === tabFile?.path ? tab.name : file.name,
              gameOrigin: {
                kind: file.path === tabFile?.path ? tab.gameOrigin.kind : "file",
                file,
                gameNumber: page,
              },
            }
          : tab,
      );
    } else if (action === "study") store.getState().goToMove(path);
    if (action !== "study") {
      setBranchRequest({
        scope: deckKey(file.path, page, next.headers.orientation ?? "white"),
        lines,
        dueOnly: action === "due",
        path,
        selectOnly: action === "scope",
        lineOnly: action === "line",
      });
      setCurrentTabSelected("practice");
      setPracticeTabSelected("train");
    }
  }
  const isPracticeRating =
    trainer.viewer || !!trainer.session || (practicing && practiceState.phase === "correct");

  const setPracticePath = useStore(store, (s) => s.setPracticePath);
  useEffect(() => {
    if (!practicing) {
      setPracticePath(null);
    }
  }, [practicing, setPracticePath]);

  useHotkeys([
    [keyMap.SAVE_FILE.keys, () => !trainer.session && userSaveFile()],
    [keyMap.CLEAR_SHAPES.keys, () => !trainer.session && clearShapes()],
  ]);
  useHotkeys([
    [keyMap.ANNOTATION_BRILLIANT.keys, () => !isPracticeRating && setAnnotation("!!")],
    [keyMap.ANNOTATION_GOOD.keys, () => !isPracticeRating && setAnnotation("!")],
    [keyMap.ANNOTATION_INTERESTING.keys, () => !isPracticeRating && setAnnotation("!?")],
    [keyMap.ANNOTATION_DUBIOUS.keys, () => !isPracticeRating && setAnnotation("?!")],
    [keyMap.ANNOTATION_MISTAKE.keys, () => !isPracticeRating && setAnnotation("?")],
    [keyMap.ANNOTATION_BLUNDER.keys, () => !isPracticeRating && setAnnotation("??")],
    [
      keyMap.PRACTICE_TAB.keys,
      () => {
        if (isRepertoire) setCurrentTabSelected("practice");
      },
    ],
    [keyMap.ANALYSIS_TAB.keys, () => setCurrentTabSelected("analysis")],
    [
      keyMap.GENERATE_REPORT.keys,
      (e) => {
        setCurrentTabSelected("analysis");
        setAnalysisTab("report");
        setReportModalOpen(true);
        e.preventDefault();
      },
    ],
    [keyMap.DATABASE_TAB.keys, () => setCurrentTabSelected("database")],
    [keyMap.ANNOTATE_TAB.keys, () => setCurrentTabSelected("annotate")],
    [keyMap.INFO_TAB.keys, () => setCurrentTabSelected("info")],
    [
      keyMap.TOGGLE_ALL_ENGINES.keys,
      (e) => {
        enable(!allEnabled);
        e.preventDefault();
      },
    ],
  ]);

  return (
    <>
      {!trainer.session && <EvalListener />}
      <Portal target="#left" style={{ height: "100%" }}>
        <Board
          lineBoard={trainer.board}
          practicing={practicing}
          editingMode={editingMode}
          boardRef={boardRef}
          selectedPiece={selectedPiece}
        />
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
            onChange={(v) => setCurrentTabSelected(v || "info")}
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
              <Tabs.Tab value="analysis" leftSection={<IconZoomCheck size="1rem" />}>
                {t("Board.Tabs.Analysis")}
              </Tabs.Tab>
              <Tabs.Tab value="database" leftSection={<IconDatabase size="1rem" />}>
                {t("Board.Tabs.Database")}
              </Tabs.Tab>
              <Tabs.Tab value="annotate" leftSection={<IconNotes size="1rem" />}>
                {t("Board.Tabs.Annotate")}
              </Tabs.Tab>
              <Tabs.Tab value="info" leftSection={<IconInfoCircle size="1rem" />}>
                {t("Board.Tabs.Info")}
              </Tabs.Tab>
            </Tabs.List>
            {isRepertoire && (
              <Tabs.Panel value="practice" flex={1} style={{ overflowY: "hidden" }}>
                <PracticePanel
                  trainer={trainer}
                  explorerOpen={explorerOpen}
                  toggleExplorer={() => {
                    setFocusExplorer(false);
                    setExplorerOpen((open) => !open);
                  }}
                  explorer={
                    inlineExplorer &&
                    explorerOpen &&
                    tabFile && (
                      <Explorer
                        file={tabFile}
                        chapter={chapter}
                        directory={documentDir}
                        focusSearch={focusExplorer}
                        close={() => setExplorerOpen(false)}
                        activate={activate}
                        trainingPath={trainer.selectedBranch}
                        trainingAnchor={trainer.anchor}
                        trainingDeck={trainer.deck}
                        clearTrainingScope={() => trainer.selectBranch([], false)}
                        training
                      />
                    )
                  }
                />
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
        {editingMode ? (
          <EditingCard
            boardRef={boardRef}
            setEditingMode={toggleEditingMode}
            selectedPiece={selectedPiece}
            setSelectedPiece={setSelectedPiece}
          />
        ) : (
          <Stack h="100%" gap="xs">
            {!trainer.session && <DetachedEval />}
            {trainer.session || trainer.viewer ? (
              <LineNotation
                trainer={trainer}
                openExplorer={canExplore ? () => openExplorer() : undefined}
              />
            ) : showExplorer && !inlineExplorer && canExplore && tabFile ? (
              <Suspense
                fallback={
                  <Text size="xs" c="dimmed">
                    Opening Repertoire Explorer…
                  </Text>
                }
              >
                <Explorer
                  file={tabFile}
                  chapter={chapter}
                  directory={documentDir}
                  focusSearch={focusExplorer}
                  close={() => setShowExplorer(false)}
                  activate={activate}
                  trainingPath={trainer.selectedBranch}
                />
              </Suspense>
            ) : (
              <GameNotation
                topBar
                openExplorer={canExplore ? () => openExplorer() : undefined}
                controls={
                  <BoardControls
                    editingMode={editingMode}
                    toggleEditingMode={toggleEditingMode}
                    dirty={dirty}
                    saveFile={userSaveFile}
                  />
                }
              />
            )}
            {!trainer.session && (
              <MoveControls
                readOnly={trainer.viewer || (showExplorer && !inlineExplorer && canExplore)}
              />
            )}
          </Stack>
        )}
      </Portal>
    </>
  );
}

export default BoardAnalysis;
