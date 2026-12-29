# Version history

In Obsidian, open a synced note or attachment, then choose **Tether: Version history** in its file menu. You can also use the Version history command with a file selected.

The history window opens the current synced Drive version and keeps dated versions visible in the left pane (above the preview on mobile). Select a version to inspect its contents. For text, **Show changes** compares the selected version with the current synced Drive version: green additions are in the current version and red removals were in the selected version. Unsynced local edits are not part of that comparison. Text is displayed safely without executing Markdown embeds. Raster images can be previewed; use **Save a copy** to open other attachments without replacing the original. Current versions cannot be restored over themselves. The in-app reader limits individual historical downloads to 8 MiB as a device-memory safeguard; this does not limit ordinary vault sync.

- **Keep and preview:** Google Drive requires older binary-file revisions (including Markdown files) to be kept before their contents can be downloaded. Tether asks before marking a revision as kept and never does so when merely listing history.
- **Restore this version:** For a synced Markdown note, Tether preserves the current Drive revision, checks that the current local and remote content still matches the reviewed snapshot, then applies the selected text as a normal local edit. If either copy changed, refresh and review again.
- **Save a copy:** Save a new file next to the original (notes and attachments). The original stays unchanged. The new file is synced normally.

Drive generally keeps unpinned revisions for 30 days, but can purge them sooner when a file has more than 100 unpinned revisions. It may not return all existing revisions. The current version is never automatically purged. Drive permits up to 200 kept versions per file, which consume your Google storage. Marking a revision as kept is permanent unless the revision is explicitly deleted. Tether never automatically deletes kept versions. For a larger revision, or if the storage or revision limit is reached, use Manage versions in Drive to inspect retention. Encrypted revisions downloaded through Drive itself are still encrypted; in-app decryption of versions larger than 8 MiB is not yet supported. This is Drive-backed version history, not a second backup service. Keep independent backups.

See [Google Drive's revision documentation](https://developers.google.com/workspace/drive/api/guides/manage-revisions).
