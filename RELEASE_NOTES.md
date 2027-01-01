## Tether 2.1.5

- Removed additional plugin settings prompts from startup, upgrades and vault setup. The switch is available only in Tether settings, with its privacy information inline.
- Additional plugin settings are enabled by default; existing deliberate choices are preserved. Switching off moves their Drive copies to Trash and stops syncing them across updated devices without deleting local files. Homepage and Iconize still sync as before. Update all linked devices before turning off; older clients are blocked from future syncs of opted-out vaults to protect local settings.
- Enabling the switch preserves the protected configuration restore; no extra confirmation modal is needed.

## Tether 2.1.4

- New connections preselect **Sync other plugin settings** and show the privacy implications before the user confirms the Drive folder. Turn it off before linking if you do not want to copy additional plugin data.
- Already linked devices keep their saved settings. If no choice was previously saved, startup offers the preselected option and privacy disclosure; unknown plugin data stays excluded until confirmation. Dismiss it to decide later or choose Keep off. Existing-vault configuration restore remains protected, and Tether credentials, device layouts and backup files stay excluded.

## Tether 2.1.3

- Restore Homepage dashboard preferences and Iconize folder icon assignments from Drive when connecting an existing vault.
- Sync intentional changes to those two plugins’ settings on linked devices; keep unknown plugin data, backups, workspace layouts, and Tether credentials excluded.
- Optional **Sync other plugin settings** switch for users who want to copy other plugins’ exact data.json files. Off by default; warns that they may hold credentials and device-specific preferences. Enabling it restores existing cloud copies before ordinary configuration sync resumes.
- If an already-linked device is missing its dashboard or icons, update to 2.1.3 and run **Tether: Restore vault settings from Drive**, then close and reopen Obsidian after sync. Ensure the correct settings have been synced to Drive first.

## Tether 2.1.2

- Protect existing vault settings during new-device restores. Fresh Obsidian defaults can no longer win just because their timestamps are newer.
- Keep configuration uploads, moves and deletions protected across interrupted restores. Close and reopen Obsidian after the initial restore; Tether verifies the restored settings before normal configuration sync resumes.
- Repair settings on an already linked device using **Tether: Restore vault settings from Drive** in the command palette. This does not reset note history or unlink the vault.
- Update all devices before reconnecting a newly restored device. If the wrong settings were already uploaded, recover the correct Drive versions or a backup first; the patch cannot infer which old settings were correct.

## Tether 2.1.1

- Use selectable text for redirect URIs and historical notes instead of direct plugin clipboard access. Copying remains available through the normal device copy action.
- Fix version-history switch styling in older Obsidian versions without losing right-to-left support.

## Tether 2.1 (2.1.0)

### Optional Drive encryption (beta)
- Encrypt current files before they are uploaded to Google Drive, or lock an existing linked vault. Unlocking rewrites current Drive files as readable copies.
- Trusted devices remember the derived encryption key locally, so normal sync resumes without asking for the password on each startup. New devices require the vault password.
- Conversion works on multiple files in parallel, with individual and overall progress. Pause or resume without re-uploading completed files; interrupted partial encrypted files restart with fresh revision keys.

### Version history
- Open earlier Drive versions from the file menu or command palette. Select a version to preview it automatically, toggle Show changes, copy its text, restore a Markdown note or save a separate copy.
- Previews stay in memory, and both earlier readable and encrypted versions work across vault encryption changes.
- Older versions must be retained in Drive before downloading. Retention is permanent, counts toward Drive storage and is limited to 200 kept revisions per file. Turn off automatic previews if preferred.

### Simpler Google sign-in
- Import your OAuth credentials JSON instead of copying credentials individually. Reuse your own credentials on other devices.
- Return from the Google sign-in callback directly to Obsidian, with manual URL verification as a fallback.
- Verify callback state and the linked Drive vault before completing authentication.

### Before upgrading
Back up your vault and update Tether on every connected device before enabling encryption. Existing unencrypted sync still works unchanged. Local files, file names and previously readable Drive revisions are not retroactively encrypted. This optional feature has not received an independent security audit. See the [encryption guide](https://github.com/Llewellyn500/obsidian-tether/blob/main/docs/encryption.md) and [history guide](https://github.com/Llewellyn500/obsidian-tether/blob/main/docs/version-history.md). Desktop preview and 146 automated tests passed; broader physical-device testing remains outstanding.

## Tether 2.0.5

- Prevent a single changing file or stale file-size report from stopping an existing vault restore. Verified matching bytes are accepted; uncertain reads are deferred and retried without losing either copy.
- Check Drive folders and local folders in bounded parallel batches, including after an interrupted full inventory. Show which folders are being checked.
- Avoid unnecessary Drive lookups for delayed change events from already synced notes, while still checking their actual bytes.

## Tether 2.0.4

- Automatically clear unedited Tether recovery copies only after the original matches the verified Drive revision and the agreement is saved. Failed or unresolved conflicts keep their copies.
- Clean up older resolved recovery files during the local inventory. Timestamp-only legacy backups move to local trash; edited, open and orphaned recovery copies are protected.

## Tether 2.0.3

- Faster mobile inventories and incremental checks: retry unavailable or changing files individually instead of replaying the complete Drive history.
- Retry a download when Drive changes the revision mid-transfer. Genuine checksum failures still protect the existing file.
- Resolve synced hidden-file conflicts automatically; prefer Drive unless the local copy is more than two minutes newer. Keep losing copies as local recovery files and quietly retry unavailable metadata.

## Tether 2.0.2

- Save conflict choices immediately and jump to the next file instead of waiting for a complete sync.
- Saved choices persist locally and run before regular sync work; temporary failures retry without repeating the choice.
- Fix false open-note warnings on mobile. Protect real unsaved editor changes and recheck reviewed bytes and Drive revisions before replacement.

## Tether 2.0.1

- Conflict choices now show immediate feedback and wait safely for any active sync.
- A confirmed resolution clears that conflict and opens the next one. If a note is open or a copy changed, Tether explains why it cannot apply the choice.
- The conflict list and empty state remain stable during background checks.
- Login details and diagnostics use selectable text instead of direct plugin clipboard access.

## Tether v2 (2.0.0)

Back up your vault and pause sync on all devices before upgrading. Install the same v2 build on every device before resuming. Keep the same Google account and linked Drive folder, then select **Sync now** to confirm the upgrade. Older clients can still overwrite files. Test with a disposable vault first.

- Simple Sync now dashboard, automatic sync settings and a dedicated conflict review tab.
- A fresh device starts downloading notes while Tether checks the remaining Drive folders.
- New conflicts appear in the file picker as Tether finds them. You can compare copies and draft a merge during sync. Save your choice when sync finishes.
- Compare the changed section, read both notes or edit a merged copy. On phones, the actions scroll clear of the bottom toolbar.
- Near-live foreground updates with short edit debounce, adaptive cloud checks and slower polling in constrained or idle conditions. Empty background checks no longer flash the dashboard or change the last-sync time. A single small note edit uses a compact status and the Sync now button stays available; attachments, multiple files, manual transfers and issues remain visible.
- A stale index from an unlinked vault is archived locally instead of blocking a new connection.
- Create a new vault or connect an existing Drive vault without copying it or matching its local name. The folder picker filters by name as you type.
- Automatic two-way sync with a durable offline queue. Tether checks both sides and retrieves incremental changes rather than scanning the entire vault every time.
- Open-note safety warnings explicitly explain which tab to close and stay visible across background checks until the issue clears.
- Open either conflict copy in its own Obsidian tab; hidden configuration and other text files have a read-only preview.
- Conflict review separates device and Drive copies using subtle theme-aware backgrounds. Merge uses the checksum-verified last agreed version to combine independent edits in place; only genuinely overlapping edits retain both variants. Without a verified common version, both differing copies are retained for manual review.
- Separate Markdown edits can merge automatically. Review overlapping edits in the sidebar; competing revisions remain recoverable.
- Renames and moves preserve Drive file IDs. Deletions go to trash; large batches require confirmation.
- Interrupted large uploads retain their Drive session locally and resume at the confirmed byte offset. Expired sessions restart safely with the reserved file ID.
- Partial downloads are retained and checksum-verified on restart. A changed remote revision starts a fresh download.
- Independent file transfers overlap with up to three desktop or two mobile workers; actual Drive rate limits or data saver reduce concurrency to one. The worker limit is visible in the sidebar. The sidebar displays each active file separately, and folder changes remain ordered.
- Tether no longer caps mobile file sizes. Phones without chunk support need enough memory to read or write the whole file.
- If you rename a note and its folder offline, Tether moves the folder first to keep both Drive IDs.
- Tether asks you to review ambiguous edits to repeated lines. An unresolved note no longer triggers a full local scan on every check.
- Added regression tests for three-device edits, interrupted uploads, expired sessions and interrupted or stale downloads.
- Physical Android/iOS memory and battery testing remains to be done.

## Tether 1.0.19

- The system dark theme now uses charcoal backgrounds, neutral borders, and underlined links across the Tether website. It updates when you change your system appearance.
- This release includes the Personal mode setup guide from 1.0.18, with steps for keeping an existing External project or connecting to a separate Personal mode project.

[Compare 1.0.18 to 1.0.19](https://github.com/Llewellyn500/obsidian-tether/compare/1.0.18...1.0.19)
