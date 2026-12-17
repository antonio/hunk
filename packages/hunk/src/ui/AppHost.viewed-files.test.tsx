import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { testRender } from "@opentui/react/test-utils";
import { act } from "react";
import type { AppBootstrap } from "../core/bootstrap";
import { loadAppBootstrap } from "../core/changeset/loaders";
import type { ExtensionEventPayloads } from "../extension-api/types";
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

/** Build a two-file unified review whose diff lines are distinct and easy to assert on screen. */
function createTestTwoFileBootstrap(alphaAfter = "export const alpha = 'changed';"): AppBootstrap {
  return {
    ...createTestVcsAppBootstrap({
      changesetId: "changeset:terminal-viewed-files",
      files: [
        createTestDiffFile({
          id: "alpha",
          path: "src/alpha.ts",
          before: lines("export const alpha = 'before';"),
          after: lines(alphaAfter),
        }),
        createTestDiffFile({
          id: "beta",
          path: "src/beta.ts",
          before: lines("export const beta = 'before';"),
          after: lines("export const beta = 'after';"),
        }),
      ],
      initialMode: "unified",
    }),
    initialSidebar: true,
  };
}

describe("AppHost terminal viewed files", () => {
  // Pressing V folds the selected file's diff body, marks its header and sidebar row viewed,
  // keeps later files visible, and pressing V again unfolds it: passes when each frame matches.
  test("pressing V folds and unfolds the selected file and updates the sidebar mark", async () => {
    const setup = await testRender(<AppHost bootstrap={createTestTwoFileBootstrap()} />, {
      width: 120,
      height: 28,
    });

    try {
      const initial = await renderFrame(setup);
      expect(initial).toContain("export const alpha = 'changed';");
      expect(initial).toContain("export const beta = 'after';");
      expect(initial).toContain("○ Viewed");

      await act(async () => {
        setup.mockInput.pressKey("V");
      });
      const folded = await renderFrame(setup);
      expect(folded).not.toContain("export const alpha = 'changed';");
      expect(folded).toContain("✓ Viewed");
      expect(folded).toContain("▸ src/alpha.ts");
      expect(folded).toContain("✓ alpha.ts");
      expect(folded).toContain("export const beta = 'after';");

      await act(async () => {
        setup.mockInput.pressKey("V");
      });
      const unfolded = await renderFrame(setup);
      expect(unfolded).toContain("export const alpha = 'changed';");
      expect(unfolded).not.toContain("✓ Viewed");
    } finally {
      setup.renderer.destroy();
    }
  });

  // Clicking the header's Viewed badge toggles viewed state without switching away from mouse
  // parity: passes when clicking ○ Viewed folds alpha.ts and clicking ✓ Viewed unfolds it.
  test("clicking the header Viewed control folds and unfolds the file", async () => {
    const setup = await testRender(<AppHost bootstrap={createTestTwoFileBootstrap()} />, {
      width: 120,
      height: 28,
    });

    try {
      const initial = await renderFrame(setup);
      const rows = initial.split("\n");
      const badgeRow = rows.findIndex((row) => row.includes("○ Viewed"));
      expect(badgeRow).toBeGreaterThanOrEqual(0);
      const badgeColumn = rows[badgeRow]!.indexOf("○ Viewed") + 2;

      await act(async () => {
        await setup.mockMouse.click(badgeColumn, badgeRow);
      });
      const folded = await renderFrame(setup);
      expect(folded).not.toContain("export const alpha = 'changed';");
      expect(folded).toContain("✓ Viewed");

      const foldedRows = folded.split("\n");
      const checkedRow = foldedRows.findIndex((row) => row.includes("✓ Viewed"));
      const checkedColumn = foldedRows[checkedRow]!.indexOf("✓ Viewed") + 2;
      await act(async () => {
        await setup.mockMouse.click(checkedColumn, checkedRow);
      });
      const unfolded = await renderFrame(setup);
      expect(unfolded).toContain("export const alpha = 'changed';");
    } finally {
      setup.renderer.destroy();
    }
  });

  // Reloading after a viewed file's content changes clears its viewed mark and unfolds its new
  // diff: passes when the updated alpha line renders after manual refresh of a patch file.
  test("reloading with changed file content clears the viewed mark and unfolds the file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hunk-viewed-reload-"));
    const patchPath = join(dir, "review.patch");
    const patchWith = (value: string) =>
      [
        "diff --git a/alpha.ts b/alpha.ts",
        "--- a/alpha.ts",
        "+++ b/alpha.ts",
        "@@ -1 +1 @@",
        "-export const alpha = 'before';",
        `+export const alpha = '${value}';`,
        "",
      ].join("\n");
    writeFileSync(patchPath, patchWith("v1"));

    try {
      const initial = await loadAppBootstrap(
        { kind: "patch", file: patchPath, options: { mode: "unified", sidebar: true } },
        { cwd: dir },
      );
      const setup = await testRender(<AppHost bootstrap={initial} />, { width: 120, height: 28 });

      try {
        const before = await renderFrame(setup);
        expect(before).toContain("export const alpha = 'v1';");

        await act(async () => {
          setup.mockInput.pressKey("V");
        });
        const folded = await renderFrame(setup);
        expect(folded).not.toContain("export const alpha = 'v1';");
        expect(folded).toContain("✓ Viewed");

        writeFileSync(patchPath, patchWith("v2"));
        await act(async () => {
          setup.mockInput.pressKey("r");
        });
        let reloaded = "";
        for (let attempt = 0; attempt < 25; attempt += 1) {
          reloaded = await renderFrame(setup);
          if (reloaded.includes("export const alpha = 'v2';")) break;
          await Bun.sleep(20);
        }
        expect(reloaded).toContain("export const alpha = 'v2';");
        expect(reloaded).not.toContain("✓ Viewed");
      } finally {
        setup.renderer.destroy();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Pressing V via the bundled UI command emits file_viewed_changed with origin "user" (never
  // "extension"), so a sync extension pushes user toggles to GitHub without confusing them with
  // its own imports: passes when V toggles alpha.ts and reports origin "user" both ways.
  test("pressing V reports file_viewed_changed with user origin to listening extensions", async () => {
    const base = createTestTwoFileBootstrap();
    const extensions = createEmptyExtensionLoadResult(base.reloadContext.cwd);
    const observed: Array<ExtensionEventPayloads["file_viewed_changed"]> = [];
    extensions.registry.eventHandlers.file_viewed_changed.push({
      extensionId: "github-viewed-sync",
      handler: (event) => {
        observed.push(event);
      },
    });
    const setup = await testRender(<AppHost bootstrap={{ ...base, extensions }} />, {
      width: 120,
      height: 28,
    });

    try {
      await renderFrame(setup);
      await act(async () => {
        setup.mockInput.pressKey("V");
      });
      await renderFrame(setup);
      expect(observed).toHaveLength(1);
      expect(observed[0]).toMatchObject({
        filePath: "src/alpha.ts",
        viewed: true,
        origin: "user",
      });

      await act(async () => {
        setup.mockInput.pressKey("V");
      });
      await renderFrame(setup);
      expect(observed).toHaveLength(2);
      expect(observed[1]).toMatchObject({
        filePath: "src/alpha.ts",
        viewed: false,
        origin: "user",
      });
    } finally {
      setup.renderer.destroy();
    }
  });
});
