import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createPtyHarness } from "./harness";

const harness = createPtyHarness();

setDefaultTimeout(40_000);

afterEach(() => {
  harness.cleanup();
});

describe("terminal viewed files (PTY)", () => {
  // Pressing V in a real PTY folds the selected file's diff body while leaving later files open,
  // and pressing V again restores the folded diff: passes when screen transitions match.
  test("pressing V folds and unfolds the selected file in the review stream", async () => {
    const configHome = harness.createIsolatedConfigHome();
    const stateHome = harness.createIsolatedConfigHome();
    const fixture = harness.createTwoFileRepoFixture();

    const session = await harness.launchHunk({
      args: ["diff", "--mode", "unified"],
      cwd: fixture.dir,
      cols: 140,
      rows: 30,
      env: { XDG_CONFIG_HOME: configHome, XDG_STATE_HOME: stateHome },
    });

    try {
      await session.waitForText(/export const add = true;/, { timeout: 20_000 });
      await harness.ensureKeyboardIsLive(session);
      const before = await session.text({ immediate: true });
      expect(before).toContain("export const add = true;");
      expect(before).toContain("export const betaValue = 1;");

      await harness.pressAndWaitForText(session, ["shift", "v"], /✓ Viewed/, { timeout: 5_000 });
      const folded = await session.text({ immediate: true });
      expect(folded).toContain("✓ Viewed");
      expect(folded).not.toContain("export const add = true;");
      expect(folded).toContain("export const betaValue = 1;");

      await harness.pressAndWaitForText(session, ["shift", "v"], /export const add = true;/, {
        timeout: 5_000,
      });
      const unfolded = await session.text({ immediate: true });
      expect(unfolded).toContain("export const add = true;");
      expect(unfolded).not.toContain("✓ Viewed");
    } finally {
      session.close();
    }
  });
});
