import {
  Badge,
  Button,
  Group,
  Paper,
  Progress,
  SimpleGrid,
  Stack,
  Text,
  ThemeIcon,
  Tooltip,
} from "@mantine/core";
import { IconBook, IconCheck, IconX } from "@tabler/icons-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { formatReviewInterval, getNextReviewTimes } from "@/components/files/opening";

export function PracticeProgress({
  stats,
  label,
  progressText,
  ariaLabel,
}: {
  stats: { practiced: number; due: number; unseen: number; total: number };
  label?: string;
  progressText?: string;
  ariaLabel?: string;
}) {
  const { t } = useTranslation();
  const percentage = (count: number) => (stats.total ? (count / stats.total) * 100 : 0);
  return (
    <>
      <Stack gap={4}>
        <Group justify="space-between">
          <Text fz="xs" fw={500}>
            {label ?? t("Board.Practice.Progress")}
          </Text>
          <Text fz="xs" c="dimmed">
            {progressText ?? `${Math.round(percentage(stats.practiced))}%`}
          </Text>
        </Group>
        <Progress.Root size="sm" aria-label={ariaLabel}>
          <Tooltip label={`${t("Board.Practice.Practiced")}: ${stats.practiced}`}>
            <Progress.Section value={percentage(stats.practiced)} color="blue" />
          </Tooltip>
          <Tooltip label={`${t("Board.Practice.Due")}: ${stats.due}`}>
            <Progress.Section value={percentage(stats.due)} color="yellow" />
          </Tooltip>
          <Tooltip label={`${t("Board.Practice.Unseen")}: ${stats.unseen}`}>
            <Progress.Section value={percentage(stats.unseen)} color="gray" />
          </Tooltip>
        </Progress.Root>
      </Stack>

      <SimpleGrid cols={3} spacing="xs">
        <Paper p="xs" withBorder radius="sm">
          <Text fz={10} tt="uppercase" c="dimmed" fw={600}>
            {t("Board.Practice.Practiced")}
          </Text>
          <Text fz="lg" fw={700} c="blue">
            {stats.practiced}
          </Text>
        </Paper>
        <Paper p="xs" withBorder radius="sm">
          <Text fz={10} tt="uppercase" c="dimmed" fw={600}>
            {t("Board.Practice.Due")}
          </Text>
          <Text fz="lg" fw={700} c="yellow">
            {stats.due}
          </Text>
        </Paper>
        <Paper p="xs" withBorder radius="sm">
          <Text fz={10} tt="uppercase" c="dimmed" fw={600}>
            {t("Board.Practice.Unseen")}
          </Text>
          <Text fz="lg" fw={700} c="dimmed">
            {stats.unseen}
          </Text>
        </Paper>
      </SimpleGrid>
    </>
  );
}

export function PracticeStartButton({
  icon,
  count,
  children,
  onClick,
  disabled,
}: {
  icon: ReactNode;
  count: number;
  children: ReactNode;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <Button
      size="sm"
      variant="light"
      flex={1}
      onClick={onClick}
      leftSection={icon}
      justify="space-between"
      disabled={disabled}
      rightSection={
        <Badge size="sm" variant="white" color="blue">
          {count}
        </Badge>
      }
    >
      {children}
    </Button>
  );
}

export function PracticeAllButton({
  label,
  onClick,
  disabled,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <Button
      size="sm"
      variant="light"
      color="gray"
      aria-label={label}
      title={label}
      onClick={onClick}
      disabled={disabled}
      leftSection={<IconBook size={16} />}
    >
      All
    </Button>
  );
}

export function PracticeFeedbackPanel({
  children,
  fullWidth,
}: {
  children: ReactNode;
  fullWidth?: boolean;
}) {
  return (
    <Paper p="sm" withBorder w={fullWidth ? "100%" : undefined}>
      {children}
    </Paper>
  );
}

export function PracticeFeedbackHeading({
  tone,
  children,
  timeTaken,
}: {
  tone: "green" | "red";
  children: ReactNode;
  timeTaken?: number;
}) {
  const Icon = tone === "green" ? IconCheck : IconX;
  return (
    <Group gap="xs">
      <ThemeIcon size="md" color={tone} variant="light" radius="xl">
        <Icon size={16} />
      </ThemeIcon>
      <Text fw={500} c={tone}>
        {children}
      </Text>
      {timeTaken !== undefined && (
        <Text fz="xs" c="dimmed">
          ({(timeTaken / 1000).toFixed(1)}s)
        </Text>
      )}
    </Group>
  );
}
export function QualityRatingPanel({
  onRate,
  card,
  timeTaken,
  times,
  heading,
}: {
  onRate: (grade: 1 | 2 | 3 | 4) => void;
  card?: import("ts-fsrs").Card;
  timeTaken?: number;
  times?: ReturnType<typeof getNextReviewTimes>;
  heading?: string;
}) {
  const { t } = useTranslation();
  const reviewTimes = times ?? (card ? getNextReviewTimes(card) : null);

  return (
    <PracticeFeedbackPanel fullWidth>
      <Stack gap="sm" align="center">
        <PracticeFeedbackHeading tone="green" timeTaken={timeTaken}>
          {heading ?? t("Board.Practice.Correct")}
        </PracticeFeedbackHeading>
        <Text fz="sm" c="dimmed">
          {t("Board.Practice.HowDifficult")}
        </Text>
        <SimpleGrid cols={4} spacing="xs" style={{ width: "100%" }}>
          <Tooltip label={t("Board.Practice.AgainHint")}>
            <Button
              color="red"
              variant="light"
              size="compact-md"
              onClick={() => onRate(1)}
              style={{ height: "auto", padding: "4px 0" }}
            >
              <Stack gap={0} align="center">
                <Text fz="xs" fw={600}>
                  {t("Board.Practice.Again")}
                </Text>
                <Text fz={10} c="dimmed">
                  {reviewTimes ? formatReviewInterval(reviewTimes[1]) : ""}
                </Text>
              </Stack>
            </Button>
          </Tooltip>
          <Tooltip label={t("Board.Practice.HardHint")}>
            <Button
              color="orange"
              variant="light"
              size="compact-md"
              onClick={() => onRate(2)}
              style={{ height: "auto", padding: "4px 0" }}
            >
              <Stack gap={0} align="center">
                <Text fz="xs" fw={600}>
                  {t("Board.Practice.Hard")}
                </Text>
                <Text fz={10} c="dimmed">
                  {reviewTimes ? formatReviewInterval(reviewTimes[2]) : ""}
                </Text>
              </Stack>
            </Button>
          </Tooltip>
          <Tooltip label={t("Board.Practice.GoodHint")}>
            <Button
              color="blue"
              variant="light"
              size="compact-md"
              onClick={() => onRate(3)}
              style={{ height: "auto", padding: "4px 0" }}
            >
              <Stack gap={0} align="center">
                <Text fz="xs" fw={600}>
                  {t("Board.Practice.Good")}
                </Text>
                <Text fz={10} c="dimmed">
                  {reviewTimes ? formatReviewInterval(reviewTimes[3]) : ""}
                </Text>
              </Stack>
            </Button>
          </Tooltip>
          <Tooltip label={t("Board.Practice.EasyHint")}>
            <Button
              color="green"
              variant="light"
              size="compact-md"
              onClick={() => onRate(4)}
              style={{ height: "auto", padding: "4px 0" }}
            >
              <Stack gap={0} align="center">
                <Text fz="xs" fw={600}>
                  {t("Board.Practice.Easy")}
                </Text>
                <Text fz={10} c="dimmed">
                  {reviewTimes ? formatReviewInterval(reviewTimes[4]) : ""}
                </Text>
              </Stack>
            </Button>
          </Tooltip>
        </SimpleGrid>
        <Text fz={10} c="dimmed">
          {t("Board.Practice.KeyboardHint")}
        </Text>
      </Stack>
    </PracticeFeedbackPanel>
  );
}
