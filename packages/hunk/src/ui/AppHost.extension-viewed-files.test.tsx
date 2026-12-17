import { describe, expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import type { AppBootstrap } from "../core/bootstrap";
import type { ExtensionEventPayloads, ExtensionReviewSnapshot } from "../extension-api/types";
import { createEmptyExtensionLoadResult } from "../extensions/types";
import { createTestVcsAppBootstrap } from "../../../../test/helpers/app-bootstrap";
import { createTestDiffFile, lines } from "../../../../test/helpers/diff-helpers";

const { TestAppHost: AppHost } = await import("../../../../test/helpers/app-host");

/** Render one settled frame after mounting or mutating the interactive review. */
async function renderFrame(setup: Awaited<ReturnType<typeof testRender>>) {
  await act(async () => {
    await setup.renderOnce();
  });
  return setup.captureCharFrame();
}

/** Build a two-file review carrying one in-process extension that imports and observes viewed marks. */
function createTestViewedExtensionBootstrap(
  observedEvents: Array<ExtensionEventPayloads["file_viewed_changed"]>,
  readLatestSnapshot: { read?: () => ExtensionReviewSnapshot | null },
): AppBootstrap {
  const base = createTestVcsAppBootstrap({
    changesetId: "changeset:extension-viewed-files",
    files: [
      createTestDiffFile({
        id: "alpha",
        path: "src/alpha.ts",
        before: lines("export const alpha = 'before';"),
        after: lines("export const alpha = 'changed';"),
      }),
      createTestDiffFile({
        id: "beta",
        path: "src/beta.ts",
        before: lines("export const beta = 'before';"),
        after: lines("export const beta = 'after';"),
      }),
    ],
    initialMode: "unified",
  });
  const extensions = createEmptyExtensionLoadResult(base.reloadContext.cwd);
  extensions.registry.eventHandlers.changeset_loaded.push({
    extensionId: "viewed-sync-test",
    handler: (_payload, ctx) => {
      readLatestSnapshot.read = () => ctx.review.snapshot();
      const snapshot = ctx.review.snapshot();
      const alpha = snapshot?.files.find((file) => file.path === "src/alpha.ts");
      if (alpha) {
        ctx.review.setFileViewed(alpha.fileKey, true);
      }
    },
  });
  extensions.registry.eventHandlers.file_viewed_changed.push({
    extensionId: "viewed-sync-test",
    handler: (event) => {
      observedEvents.push(event);
    },
  });
  return {
    ...base,
    extensions,
  };
}

describe("AppHost extension viewed-file controls and events", () => {
  // An extension subscribing to changeset_loaded can read ctx.review.snapshot(), mark files via
  // ctx.review.setFileViewed(), see viewed: true in subsequent snapshots, and receive
  // file_viewed_changed with origin: "extension": passes when both snapshot and event match.
  test("imports viewed marks on changeset_loaded and emits file_viewed_changed with extension origin", async () => {
    const observed: Array<ExtensionEventPayloads["file_viewed_changed"]> = [];
    const reader: { read?: () => ExtensionReviewSnapshot | null } = {};
    const setup = await testRender(
      <AppHost bootstrap={createTestViewedExtensionBootstrap(observed, reader)} />,
      { width: 120, height: 28 },
    );

    try {
      for (let attempt = 0; attempt < 15; attempt += 1) {
        await renderFrame(setup);
        if (observed.length > 0) break;
        await Bun.sleep(15);
      }

      const after = reader.read?.();
      expect(after?.files.map((file) => [file.path, file.viewed])).toEqual([
        ["src/alpha.ts", true],
        ["src/beta.ts", false],
      ]);
      expect(observed).toHaveLength(1);
      expect(observed[0]).toMatchObject({
        filePath: "src/alpha.ts",
        viewed: true,
        origin: "extension",
      });
    } finally {
      setup.renderer.destroy();
    }
  });
});
