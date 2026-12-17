import { describe, expect, test } from "bun:test";
import { applyReviewIntent } from "../core/review/intents";
import { selectIsReviewFileViewed } from "../core/review/selectors";
import { createReviewStore } from "../core/review/store";
import { createTestReviewState } from "../../../../test/helpers/review-store-helpers";
import { createExtensionReviewViewedControls } from "./reviewViewed";

/** Build a live store-backed review handle matching what the review producer exposes. */
function createTestReviewHandle() {
  const store = createReviewStore(
    createTestReviewState([{ key: "alpha" }, { key: "beta" }]).document,
  );
  return {
    store,
    review: {
      getPositionedReviewState: () => ({ generation: "gen:1", state: store.getSnapshot() }),
      applyIntent: (intent: Parameters<typeof applyReviewIntent>[1]) =>
        applyReviewIntent(store, intent),
    },
  };
}

describe("createExtensionReviewViewedControls", () => {
  // Valid calls mark and unmark a file through files/set-viewed, report changed=false on
  // idempotent repeats, and notify onExtensionChange only when state actually changes.
  test("marks and unmarks viewed files and reports idempotent writes without re-notifying", () => {
    const { store, review } = createTestReviewHandle();
    const recorded: Array<{ fileKey: string; viewed: boolean }> = [];
    const controls = createExtensionReviewViewedControls({
      isLive: () => true,
      getReview: () => review,
      onExtensionChange: (change) => recorded.push(change),
    });

    expect(controls.setFileViewed("alpha", true)).toEqual({ ok: true, changed: true });
    expect(selectIsReviewFileViewed(store.getSnapshot(), "alpha")).toBe(true);
    expect(recorded).toEqual([{ fileKey: "alpha", viewed: true }]);

    // Repeating the same state succeeds with changed: false and does not fire another origin record.
    expect(controls.setFileViewed("alpha", true)).toEqual({ ok: true, changed: false });
    expect(recorded).toEqual([{ fileKey: "alpha", viewed: true }]);

    expect(controls.setFileViewed("alpha", false)).toEqual({ ok: true, changed: true });
    expect(selectIsReviewFileViewed(store.getSnapshot(), "alpha")).toBe(false);
    expect(recorded).toEqual([
      { fileKey: "alpha", viewed: true },
      { fileKey: "alpha", viewed: false },
    ]);
  });

  // Unknown files, expired generations, and malformed arguments return structured refusals
  // instead of throwing: passes when every refusal carries its exact code and leaves state intact.
  test("refuses expired leases, missing files, and malformed inputs without throwing", () => {
    const { store, review } = createTestReviewHandle();
    let live = true;
    const controls = createExtensionReviewViewedControls({
      isLive: () => live,
      getReview: () => review,
    });

    expect(controls.setFileViewed("", true)).toMatchObject({ ok: false, code: "invalid-input" });
    expect(controls.setFileViewed("alpha", "yes" as never)).toMatchObject({
      ok: false,
      code: "invalid-input",
    });
    expect(controls.setFileViewed("missing", true)).toMatchObject({
      ok: false,
      code: "file-not-found",
    });

    live = false;
    expect(controls.setFileViewed("alpha", true)).toMatchObject({
      ok: false,
      code: "unavailable",
    });
    expect(selectIsReviewFileViewed(store.getSnapshot(), "alpha")).toBe(false);
  });
});
