/**
 * Builds `ctx.review.setFileViewed`: the viewed-file writes extension commands and lifecycle
 * handlers make on the live review.
 *
 * Extension input is untrusted, so every argument is checked here before lowering to core's
 * `files/set-viewed` intent, and every refusal returns a structured result instead of throwing.
 * Controls expire with the review generation they were minted for and then answer `unavailable`.
 */
import type { ReviewIntent, ReviewIntentFacts } from "../core/review/intents";
import { selectIsReviewFileViewed } from "../core/review/selectors";
import type { ReviewState } from "../core/review/state";
import type {
  ExtensionReviewViewedControls,
  ExtensionReviewViewedWriteResult,
} from "../extension-api/types";

/** The review handle viewed-file controls read and write through. */
export interface ExtensionViewedWriteReview {
  getPositionedReviewState(): { generation: string; state: ReviewState } | undefined;
  applyIntent(intent: ReviewIntent, facts?: ReviewIntentFacts): unknown;
}

/** What viewed-file controls need from their host. */
export interface ExtensionReviewViewedControlsOptions {
  /** False once the review generation these controls belong to is gone. */
  isLive: () => boolean;
  /** The current review, or undefined while none is mounted. */
  getReview: () => ExtensionViewedWriteReview | undefined;
  /** Called immediately before an extension-originated viewed change is applied. */
  onExtensionChange?: (change: { fileKey: string; viewed: boolean }) => void;
}

const UNAVAILABLE: ExtensionReviewViewedWriteResult = Object.freeze({
  ok: false,
  code: "unavailable",
  message: "These viewed-file controls belong to a review that is no longer current.",
});

/** Create generation-scoped viewed-file write controls for one extension context. */
export function createExtensionReviewViewedControls({
  isLive,
  getReview,
  onExtensionChange,
}: ExtensionReviewViewedControlsOptions): ExtensionReviewViewedControls {
  return Object.freeze({
    setFileViewed(fileKey: string, viewed: boolean): ExtensionReviewViewedWriteResult {
      if (typeof fileKey !== "string" || fileKey.length === 0) {
        return Object.freeze({
          ok: false,
          code: "invalid-input",
          message: "setFileViewed requires a non-empty fileKey string.",
        });
      }
      if (typeof viewed !== "boolean") {
        return Object.freeze({
          ok: false,
          code: "invalid-input",
          message: "setFileViewed requires a boolean viewed flag.",
        });
      }
      if (!isLive()) {
        return UNAVAILABLE;
      }

      const review = getReview();
      const positioned = review?.getPositionedReviewState();
      if (!review || !positioned) {
        return UNAVAILABLE;
      }

      const file = positioned.state.document.files.find((candidate) => candidate.key === fileKey);
      if (!file) {
        return Object.freeze({
          ok: false,
          code: "file-not-found",
          message: `No reviewed file matches fileKey "${fileKey}".`,
        });
      }

      if (selectIsReviewFileViewed(positioned.state, fileKey) === viewed) {
        return Object.freeze({ ok: true, changed: false });
      }

      onExtensionChange?.({ fileKey, viewed });
      review.applyIntent({ type: "files/set-viewed", fileKey, viewed });
      return Object.freeze({ ok: true, changed: true });
    },
  });
}
