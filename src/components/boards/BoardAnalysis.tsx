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
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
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
import ScopeControls from "@/features/unifiedRepertoire/ScopeControls";
import ScopeCoverage from "@/features/unifiedRepertoire/ScopeCoverage";
import ScopedBoard from "@/features/unifiedRepertoire/ScopedBoard";
import { combinePrefixes, indexChapters, positionKey } from "@/features/unifiedRepertoire";
import {
  ScopedPositionControls,
  useScopedPosition,
} from "@/features/unifiedRepertoire/scopedPosition";
import { useScope } from "@/features/unifiedRepertoire/useScope";
import { defaultTree, getNodeAtPath } from "@/utils/treeReducer";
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
  const activeTree = useMemo(() => ({ ...defaultTree(root.fen), root, headers }), [root, headers]);
  const fen = getNodeAtPath(root, position).fen;
  const selection = useScope(
    isRepertoire ? tabFile : undefined,
    getTabGameNumber(currentTab),
    activeTree,
    fen,
    isRepertoire && currentTabSelected === "practice" && !editingMode,
  );
  const scopedPosition = useScopedPosition(
    selection,
    currentTabSelected === "practice" && training.mode === "position" && !editingMode,
  );
  const scopedCard = scopedPosition.state;
  const lineActive = training.active;
  const trainingActive = lineActive || Boolean(scopedCard);

  function startLine(path: number[]) {
    if (!selection.other) {
      training.start(path);
      return;
    }
    const selectedKey = positionKey(getNodeAtPath(root, path).fen);
    const fromPosition = selection.scope === "position";
    const sources = fromPosition
      ? selectedKey === positionKey(fen)
        ? selection.index?.matching
        : selectedKey
          ? indexChapters(selection.eligible ?? [], selection.color, selectedKey).matching
          : undefined
      : selectedKey
        ? selection.index?.positions.get(selectedKey)?.sources
        : undefined;
    const node = combinePrefixes(sources?.map((source) => source.node) ?? []);
    if (!node) {
      training.setScopeError("No eligible chapter contains this position in the chosen scope.");
      return;
    }
    training.start(path, {
      node,
      color: selection.color,
      key: JSON.stringify([selection.scope, selection.selected, selectedKey]),
    });
  }

  const practicing =
    !selection.other &&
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
    [keyMap.SAVE_FILE.keys, () => !trainingActive && userSaveFile()],
    [keyMap.CLEAR_SHAPES.keys, () => !trainingActive && clearShapes()],
  ]);
  useHotkeys([
    [
      keyMap.ANNOTATION_BRILLIANT.keys,
      () => !trainingActive && !isPracticeRating && setAnnotation("!!"),
    ],
    [keyMap.ANNOTATION_GOOD.keys, () => !trainingActive && !isPracticeRating && setAnnotation("!")],
    [
      keyMap.ANNOTATION_INTERESTING.keys,
      () => !trainingActive && !isPracticeRating && setAnnotation("!?"),
    ],
    [
      keyMap.ANNOTATION_DUBIOUS.keys,
      () => !trainingActive && !isPracticeRating && setAnnotation("?!"),
    ],
    [
      keyMap.ANNOTATION_MISTAKE.keys,
      () => !trainingActive && !isPracticeRating && setAnnotation("?"),
    ],
    [
      keyMap.ANNOTATION_BLUNDER.keys,
      () => !trainingActive && !isPracticeRating && setAnnotation("??"),
    ],
    [
      keyMap.PRACTICE_TAB.keys,
      () => {
        isRepertoire && setCurrentTabSelected("practice");
      },
    ],
    [keyMap.ANALYSIS_TAB.keys, () => !trainingActive && setCurrentTabSelected("analysis")],
    [
      keyMap.GENERATE_REPORT.keys,
      (e) => {
        if (trainingActive) return;
        setCurrentTabSelected("analysis");
        setAnalysisTab("report");
        setReportModalOpen(true);
        e.preventDefault();
      },
    ],
    [keyMap.DATABASE_TAB.keys, () => !trainingActive && setCurrentTabSelected("database")],
    [keyMap.ANNOTATE_TAB.keys, () => !trainingActive && setCurrentTabSelected("annotate")],
    [keyMap.INFO_TAB.keys, () => !trainingActive && setCurrentTabSelected("info")],
    [
      keyMap.TOGGLE_ALL_ENGINES.keys,
      (e) => {
        if (trainingActive) return;
        enable(!allEnabled);
        e.preventDefault();
      },
    ],
  ]);

  return (
    <>
      {!trainingActive && <EvalListener />}
      <Portal target="#left" style={{ height: "100%" }}>
        {scopedCard ? (
          <ScopedBoard
            boardRef={boardRef}
            fen={scopedCard.position.fen}
            color={selection.color}
            movable={scopedCard.feedback !== "correct" && scopedCard.feedback !== "incorrect"}
            submit={scopedPosition.submit}
          />
        ) : lineActive && training.session ? (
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
                disabled={trainingActive}
                leftSection={<IconZoomCheck size="1rem" />}
              >
                {t("Board.Tabs.Analysis")}
              </Tabs.Tab>
              <Tabs.Tab
                value="database"
                disabled={trainingActive}
                leftSection={<IconDatabase size="1rem" />}
              >
                {t("Board.Tabs.Database")}
              </Tabs.Tab>
              <Tabs.Tab
                value="annotate"
                disabled={trainingActive}
                leftSection={<IconNotes size="1rem" />}
              >
                {t("Board.Tabs.Annotate")}
              </Tabs.Tab>
              <Tabs.Tab
                value="info"
                disabled={trainingActive}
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
                    disabled={trainingActive || practiceState.phase !== "idle"}
                    data={[
                      { value: "position", label: "Position Training" },
                      { value: "line", label: "Line Training" },
                    ]}
                    onChange={(value) => {
                      if (value === "line") training.selectLine();
                      else training.setMode("position");
                    }}
                  />
                  {selection.multi && !trainingActive && practiceState.phase === "idle" && (
                    <ScrollArea type="auto" mah="40%">
                      <ScopeControls selection={selection} />
                    </ScrollArea>
                  )}
                  {training.mode === "line" ? (
                    <ScrollArea flex={1} mih={0} type="auto">
                      <LineTrainingPanel
                        training={{ ...training, start: startLine }}
                        position={position}
                        canStart={!editingMode && (!selection.other || Boolean(selection.index))}
                      />
                    </ScrollArea>
                  ) : selection.other ? (
                    <ScrollArea flex={1} mih={0} type="auto">
                      <ScopedPositionControls trainer={scopedPosition} />
                      {!scopedCard && <ScopeCoverage selection={selection} fen={fen} />}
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
        {scopedCard ? (
          <Text p="sm" size="sm">
            Repertoire position review
          </Text>
        ) : lineActive && training.session ? (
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
