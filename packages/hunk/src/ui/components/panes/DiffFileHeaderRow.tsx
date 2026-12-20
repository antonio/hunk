import type { MouseEvent as TuiMouseEvent } from "@opentui/core";
import type { DiffFile } from "../../../core/changeset/model";
import { fileHeaderStats, fitFileHeaderLabel } from "../../lib/fileHeader";
import type { AppTheme } from "../../themes";

const VIEWED_BADGE_TEXT = "✓ Viewed ";
const UNVIEWED_BADGE_TEXT = "○ Viewed ";
const VIEWED_PREFIX_WIDTH = 2;
/** Minimum header label width needed before drawing an unviewed toggle badge beside the path. */
const UNVIEWED_BADGE_MIN_LABEL_WIDTH = 48;

interface DiffFileHeaderRowProps {
  file: DiffFile;
  headerLabelWidth: number;
  headerStatsWidth: number;
  theme: AppTheme;
  viewed?: boolean;
  onSelect?: () => void;
  onToggleViewed?: () => void;
}

/** Render one file header row in the review stream or sticky overlay. */
export function DiffFileHeaderRow({
  file,
  headerLabelWidth,
  headerStatsWidth,
  theme,
  viewed = false,
  onSelect,
  onToggleViewed,
}: DiffFileHeaderRowProps) {
  const { additionsText, deletionsText } = fileHeaderStats(file);
  const showToggleBadge =
    Boolean(onToggleViewed) && (viewed || headerLabelWidth >= UNVIEWED_BADGE_MIN_LABEL_WIDTH);
  const badgeText = showToggleBadge ? (viewed ? VIEWED_BADGE_TEXT : UNVIEWED_BADGE_TEXT) : "";
  const prefixWidth = viewed ? VIEWED_PREFIX_WIDTH : 0;
  const effectiveLabelWidth = Math.max(0, headerLabelWidth - prefixWidth - badgeText.length);
  const { filename, stateLabel } = fitFileHeaderLabel(file, effectiveLabelWidth);

  return (
    <box
      style={{
        width: "100%",
        height: 1,
        flexShrink: 0,
        flexDirection: "row",
        justifyContent: "space-between",
        paddingLeft: 1,
        paddingRight: 1,
        backgroundColor: theme.panel,
      }}
      onMouseUp={onSelect}
    >
      {/* Clicking the file header jumps the main stream selection without collapsing to a single-file view. */}
      <box style={{ flexDirection: "row" }}>
        {viewed ? <text fg={theme.badgeAdded}>▸ </text> : null}
        <text fg={viewed ? theme.muted : theme.text}>{filename}</text>
        {stateLabel && <text fg={theme.muted}>{stateLabel}</text>}
      </box>
      <box style={{ flexDirection: "row", height: 1 }}>
        {showToggleBadge && onToggleViewed ? (
          <box
            style={{ height: 1, flexDirection: "row" }}
            onMouseUp={(event: TuiMouseEvent) => {
              event.stopPropagation();
              onToggleViewed();
            }}
          >
            <text fg={viewed ? theme.badgeAdded : theme.muted}>{badgeText}</text>
          </box>
        ) : null}
        <box
          style={{
            width: headerStatsWidth,
            height: 1,
            flexDirection: "row",
            justifyContent: "flex-end",
          }}
        >
          <text fg={theme.badgeAdded}>{additionsText}</text>
          <text fg={theme.muted}> </text>
          <text fg={theme.badgeRemoved}>{deletionsText}</text>
          <text fg={theme.muted}> </text>
        </box>
      </box>
    </box>
  );
}
