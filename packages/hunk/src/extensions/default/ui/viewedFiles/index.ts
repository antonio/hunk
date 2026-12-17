/**
 * Bundled terminal command that toggles the selected file's viewed mark.
 *
 * Registered through the public extension API (`hunk.review.toggleFileViewed`, default `V`)
 * so the terminal gets viewed-file folding without colliding with `--web`'s `hunk.web.toggleViewed`
 * in the shared command catalog, and without bypassing `ctx.review.setFileViewed`.
 */
import type { ExtensionFactory } from "../../../../extension-api/types";

/** Command id within the Hunk vendor namespace: `hunk.review.toggleFileViewed`. */
export const BUNDLED_TOGGLE_FILE_VIEWED_COMMAND_ID = "review.toggleFileViewed";

const registerBundledViewedFiles: ExtensionFactory = (hunk) => {
  hunk.registerCommand(
    {
      id: BUNDLED_TOGGLE_FILE_VIEWED_COMMAND_ID,
      title: "Toggle file viewed",
      key: "V",
    },
    (ctx) => {
      const selected = ctx.selection.file;
      const snapshot = ctx.review.snapshot();
      if (!selected || !snapshot) return;

      const file = snapshot.files.find((candidate) => candidate.runtimeId === selected.id);
      if (!file) return;

      ctx.review.setFileViewed(file.fileKey, !file.viewed);
    },
  );
};

export default registerBundledViewedFiles;
