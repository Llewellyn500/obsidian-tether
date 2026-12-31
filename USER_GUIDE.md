# Tether user guide

[Back to the README](README.md) | [Release notes](RELEASE_NOTES.md)

Detailed setup, sync behaviour, recovery, troubleshooting and privacy information.

## Optional encryption and version history

Tether 2.1 supports [encrypted Drive vaults](docs/encryption.md) and in-place Lock/Unlock conversion of current Drive files. Enter the encryption password when connecting a new device. Tether remembers a derived key in the device's app profile and resumes sync automatically on restart. If that key is unavailable, only cloud sync pauses, not local editing. Previous Drive revisions are not converted. The passphrase itself is never stored. File and folder names are not encrypted, and local files remain readable.

Open a synced note or attachment's file menu or command palette and choose **Version history**. Select an earlier version to open it automatically (Drive permanently retains a version before it can be downloaded). Preview it in memory, then restore safely or save a separate copy. Read [version history details and retention limits](docs/version-history.md).

## How sync works

On a fresh device, create an empty Obsidian vault and choose **Use an existing vault**. Select the Drive folder that holds your notes. Tether starts downloading notes as it finds them. The sidebar shows how many items it has found while it checks the remaining folders.

During an existing-vault restore, Tether treats Drive configuration as authoritative and protects it against the new device's default settings. When sync finishes, close and reopen Obsidian as prompted. Tether verifies the restored settings on the fresh launch before allowing settings uploads again. This protection persists across interruptions. Notes continue to sync normally.

If settings were reset on an already-linked device, first ensure the correct settings are on Drive (restore a backup or the earlier Drive versions if needed). Update Tether, then run **Tether: Restore vault settings from Drive** using the command palette. Let sync finish, then close and reopen Obsidian. The command preserves your note history and linked vault. From 2.1.3, it also restores Homepage’s dashboard choice and Iconize’s folder icon assignments. Update the source device and sync first if these settings are not already in Drive; then restore on the destination device. For new connections starting in 2.1.4, **Sync other plugin settings** is preselected in the folder picker, with a privacy disclosure. Review it and turn the option off before confirming the folder if you do not want this. Upgrading an already linked vault preserves its existing choice. If you have never saved a choice, Tether offers the same preselected option on startup, but still excludes unknown plugin data until you confirm. Choose **Keep off** to decline permanently or dismiss the prompt to decide on your next launch; normal note sync continues. You can change **Sync other plugin settings** in Tether settings on each device you trust. Other plugins may store sign-in tokens, API keys and device-specific state in their data.json files. Review their contents before enabling. Tether restores existing Drive copies first; after the protected sync and restart, normal hidden-file conflict rules apply automatically. Disable the setting to stop syncing those files on that device; it does not remove copies already stored in Drive.

Tether checks for changes when Obsidian starts, reconnects or returns to the foreground. After you stop editing, Tether waits about 0.75 seconds before starting sync. While you are actively using Obsidian, it checks Drive about every 3 seconds. After a minute without interaction, it backs off towards the selected idle interval (15 seconds by default). Hidden desktop windows, constrained networks and failures use slower checks; suspended mobile apps catch up on return. Actual delivery time depends on Google Drive and connectivity. The interval in settings is the longest wait between checks. Zero turns off scheduled checks and edit-triggered sync. Startup sync has its own switch.

**Sync now** checks both this device and Drive. Automatic sync is on by default; the settings toggle lets you turn it off temporarily without losing the queue. The maximum time between cloud checks controls how long Tether can wait while idle, not how frequently local edits trigger sync. Open the Tether sidebar for real file-transfer progress and the last successful sync. Routine background checks stay quiet, and queued edits do not automatically expand diagnostics. Open **Conflicts** to review different versions in a separate tab.

Independent files sync concurrently, with up to three workers on desktop and two on mobile. Tether uses one worker when Google Drive actually rate-limits requests or when data saver is on, prioritises queued edits and Markdown notes, and keeps folder operations and deletion review ordered. Each file retains its own checksum and restart-safe checkpoint.

On Android and iOS, keep Obsidian open until sync finishes. Tether has no file size limit for mobile uploads. It sends large files to Drive in chunks. Some phones need enough free memory to read or write the whole file at once. Device storage and Drive quotas still apply.

For regular vaults, if an upload stops, Tether resumes where Drive left off while the session is valid. Encrypted vault uploads restart with a fresh revision key after an interruption. Downloads resume when the saved bytes match the same Drive revision and the device can check them in chunks. Otherwise Tether restarts the download.

### Upgrading an existing vault

1. Make a backup, pause sync and check that every device has Tether 2.0.0 or later. Older clients can still overwrite files or mirror deletions. They cannot read the new protocol marker.
2. Keep the existing Google account and linked Drive folder. The local vault name can differ once the Drive folder ID is known. Run **Sync now** to confirm the switch to two-way sync. Tether stops if it detects an incompatible marker or a different root.
3. The first check matches Drive IDs and compares file contents. Identical copies need no upload. Review files that differ without a common version. Resume automatic sync on your devices.

### Edits and recovery

- If only one copy changed, Tether uses that edit. It can combine separate line edits in Markdown using the last agreed text. It never merges binary files as text.
- If edits overlap or Tether can't tell which repeated line changed, it keeps your original and saves the Drive copy beside it with `Tether recovery` in the name. Open **Review conflicts** during sync. New files appear automatically. Tap the file count to switch between them.
- **Changes** shows the section where the notes differ. **Full notes** shows both copies. **Merge** combines independent edits and keeps overlapping edits from both copies for you to review. Your draft stays in the tab when you switch files. Choose **Keep device copy**, **Keep Drive copy** or **Save merged note** even while sync is running. Tether saves each choice locally, moves straight to the next conflict, then applies the saved choices ahead of normal sync work. Saved choices survive restarts and temporary network failures. A changed copy returns for review; an open note with unsaved edits waits safely until its editor can be updated. Check the sidebar for queued choices and any blocked files. Tether automatically removes unedited recovery copies after verifying that the selected original and Drive match. Old timestamp-only backups move to local trash for safety.
- Conflicts in previously synced hidden files (such as Obsidian settings) are resolved in the background: the Drive copy wins unless the local copy is more than two minutes newer. Settings without an agreed version, or protected during an existing-vault restore, always use the existing Drive copy. Tether keeps a temporary recovery copy until the winning version is verified on both sides, then removes it. Excluded secrets and device-specific files remain excluded.
- If Drive changes a file during download, Tether retries the current revision and compares both copies instead of treating a normal edit as corruption. Unavailable files retain a durable retry entry and do not force repeat full-vault scans. A local file whose reported size changes while reading is deferred instead of stopping the restore. If its actual bytes match the verified Drive checksum, Tether can safely accept the matching copy despite stale metadata. Full Drive and local inventories use bounded parallel folder listings; the sidebar identifies which folders are being checked.
- A Drive update can race another write. Tether rechecks the revision, records the starting revision, verifies the upload and checks history for intervening edits. If prompted, open **Manage versions** in Drive, save any version you need, then confirm the review in Tether. Google limits [revisions kept permanently](https://developers.google.com/workspace/drive/api/guides/manage-revisions). A failed check stays visible for retry.
- Renaming or moving an item in Obsidian updates the same Drive ID. If two devices rename it, the committed Drive name takes precedence. A conflicting edit takes priority over a deletion.
- Deleting a tracked file in Obsidian sends it to Drive Trash. Confirmed Drive deletions move unchanged copies to local trash. Review large batches with a manual sync. Restore mistakes from trash. Tether keeps deletion records locally. After a long absence, an inaccessible or missing Drive file stays pending for review. Check the account and folder before restoring a copy.
- **Offline** and **Pending** changes survive restarts. For **Failed**, check the sidebar, fix the connection, permissions or free space and retry. If a replacement was interrupted, check the original and its `.tether-backup` before removing either copy. Keep independent backups.

### What stays local

Tether uses the Drive change feed after setup. It checks the full tree if the cursor expires or the index needs rebuilding. A local inventory at startup and about once an hour catches changes that Obsidian events miss.

Upload session URLs stay in the local journal; never share it or diagnostic files containing private paths. Partial downloads and their checkpoint files stay local until verified. The index, queued changes and Markdown comparison copies live under the vault configuration directory in `gdrive-sync.json`, `gdrive-sync.json.journal` and `.cache/tether/`. Keep these files on their original device. Tether skips its own plugin directory, other plugins’ `data.json` files except the exact settings files for Handwriting, Homepage and Iconize (or when expressly opted in), workspace layouts, diagnostics, recovery files, caches, trash and common credential files. Keep secrets outside your vault. Tether cannot detect credentials embedded in notes or arbitrary configuration files.

### Handwriting by Alan

Tether includes the hidden `.handwriting` folder and its JSON files in vault sync. Keep the note's `handwriting-page-id` property intact: it links the note to its ink.

In the Markdown editor, Tether preserves the text width and font size recorded by most of the note's anchored strokes. This keeps Handwriting's line anchors usable when a phone note opens on a wider desktop. Handwritten notes can therefore have a narrower text column than ordinary notes. Custom ink folders configured in Handwriting are supported.

This is an editor layout workaround, not a conversion of the ink. It leaves stroke coordinates unchanged. Reading mode uses Handwriting's separate renderer and is not covered. Notes with mixed writing layouts, different fonts/themes, or unanchored older ink may still need adjustment. Use the editor for the verified alignment behavior, and keep matching themes/fonts across devices.

## Compatibility

- Minimum Obsidian version: `0.15.0`
- Plugin id: `tether`
- Manifest setting: `isDesktopOnly: false`
- Designed for desktop and mobile-compatible Obsidian environments.
- Sync and auth network calls use Obsidian's `requestUrl` API and avoid Node/Electron-only APIs in the mobile path.
- Sign-in opens Google in the system browser and redirects to Tether's GitHub Pages callback page. Select Open in Obsidian on the callback page, or copy the full returned URL back into Obsidian to finish login if the browser cannot return to the correct vault.

## Privacy, security, and disclosures

- Tether requires a Google account and your own Google Cloud project.
- Tether does not ship with shared Google credentials.
- Tether connects to Google OAuth and Google Drive APIs.
- Tether requests these Google scopes: `https://www.googleapis.com/auth/drive`, `https://www.googleapis.com/auth/drive.metadata.readonly`, `openid`, and `email`.
- Tether stores your access token, refresh token, selected folder, and plugin settings in local Obsidian plugin data.
- Tether reads and writes files in your vault, including `.obsidian`, in order to synchronize content.
- No ads, telemetry, or third-party analytics are used in the current plugin code.
- Tether is not affiliated with Google or Obsidian.

### Disclosures

- Plugin might make requests to 5 external domains: `accounts.google.com`, `oauth2.googleapis.com`, `llewellyn500.github.io`, `raw.githubusercontent.com`, and `www.googleapis.com`.
- Login links, credentials, diagnostics, redirect URIs and historical notes use selectable text. Use your normal copy action; the plugin never accesses the system clipboard directly. The separate browser callback page copies its URL only when you choose **Copy URL**.
- Base64 encoding is used for data representation, including encrypted file headers; encryption uses Web Crypto, not base64.
- Vault read: reads individual vault files via the Obsidian API (`vault.read`, `vault.cachedRead`).
- Vault write: creates or modifies vault files via the Obsidian API (`vault.modify`, `vault.create`, etc.).
- Malware scan not available.
- Obfuscation scan not available.
- Network requests scan not available.

## Full Google Cloud setup

Use **Personal mode** when you sync with your own Google account. Only the account that creates the Personal mode app can authorize it. Google skips app verification and the unverified-app warning for that account, and the seven-day Testing token limit does not apply. [Google's Personal mode guide](https://support.google.com/cloud/answer/15544987?hl=en#quick_setup_personal)

<details>
<summary>Open the full setup walkthrough</summary>

### 1. Create a Personal mode OAuth client

1. Open [Google's Personal mode setup](https://console.cloud.google.com/auth/overview/personal) and sign in with the Google account you want Tether to sync with.
2. Create a Personal mode project or select an existing Personal mode project.
3. Choose `Web application` and enter the following value under `Authorized redirect URIs`.

```text
https://llewellyn500.github.io/obsidian-tether/oauth/callback.html
```

4. Create the client. Download its JSON file (or save the Client ID and Client Secret) before closing the dialog. Keep it private.

### 2. Enable the Google Drive API

1. Select the same project in Google Cloud Console.
2. Open `APIs & Services` → `Library`, search for `Google Drive API`, and select `Enable`.

### 3. Connect Tether

1. In Obsidian, open Tether settings and select Import JSON to read the OAuth credentials downloaded from Google Cloud. Alternatively enter the Client ID and Client Secret and select Continue.
2. Select Sign in with Google, sign in with the account that created the Personal mode app, and grant Drive access.
3. Select Open in Obsidian on the callback page. If the browser cannot return to the original vault, copy the full callback URL and paste it into Authorization URL in that vault, then select Verify Login. Complete the attempt within 20 minutes.

For another device, copy credentials from a configured Tether settings page and transfer them privately; paste them via Paste credentials. Each device signs in independently. Do not share or copy the entire Tether plugin data file.

### 4. Choose a sync folder

1. Choose **Create vault** to start a new Drive vault. Pick the parent folder; Tether creates a new folder named after your local vault.
2. Or select **Choose vault**, open the existing vault in Drive and choose **Use this vault**. The same Drive vault can be linked from an empty Obsidian vault with any local name.
3. Wait for the initial reconciliation to finish. No manual vault copy is required.

### If you already have an External project

You can keep using your current project, credentials, and billing setup. To remove the warning on that project, submit Tether's Drive permissions for review in Google Auth Platform → Verification Center. [Google's verification guide](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification)

Google sets Personal mode when you create a project. If you prefer this route, create a separate Personal mode project alongside your External project. In Tether, select `Log Out` if you're signed in, then select `Edit Keys`, paste the new credentials, and sign in with the Google account that created the Personal mode app. Repeat on every device or vault that uses the old credentials.

### Troubleshooting folder picker 403 errors

If login succeeds but the vault picker fails with `Google Drive API Error` or `status 403`, check these items in the same Google Cloud project that owns your OAuth client:

1. Open `APIs & Services` > `Library` and confirm `Google Drive API` is enabled.
2. For a Personal mode client, confirm you're signed in with the Google account that created it and granted the requested Drive permissions.
3. If you're still using an External app in `Testing`, open `Audience` and confirm your Google account is listed under `Test users`.
4. If you changed OAuth settings or permissions, log out of Tether and sign in again before selecting a folder.
5. If this is a Google Workspace account, an admin policy may block third-party Drive apps until the app is allowed by the workspace admin.

</details>

## Support

If you run into a bug or want to request an improvement, open an issue in the repository used to publish this plugin.

## Author

Llewellyn Paintsil

[GitHub profile](https://github.com/Llewellyn500)

## License

MIT
