# Tether

Tether is a Google Drive sync plugin for Obsidian that keeps your vault structure in sync using your own Google Cloud project and Google account.

> Push during setup, pull when Obsidian opens, then push local changes back on the timer.

## Why Tether

Tether is built for people who want a self-managed sync workflow across desktop and mobile-compatible Obsidian setups without relying on shared credentials. It creates a dedicated folder for your vault in Google Drive, keeps the folder structure intact, and separates pull and push actions so each direction is predictable.

## Highlights

| Feature | What it means |
| --- | --- |
| Full-vault sync | Syncs notes, attachments, nested folders, and the `.obsidian` folder |
| Directional sync | Pull from Google Drive or push local changes with separate commands and sidebar buttons |
| Your own credentials | Uses your Google Cloud OAuth client instead of a shared backend |
| Mobile-friendly networking | Uses Obsidian's `requestUrl` API for Google OAuth and Drive requests |
| Built-in setup flow | Includes an in-app setup guide, login flow, folder picker, and sync status sidebar |
| Automatic syncing | Pulls on startup and pushes on the configured interval |

## How it works

1. Create a Google Cloud OAuth client in Personal mode with the Google account you use for Drive.
2. Enable the Google Drive API in your project and use Tether's callback URL as the authorized redirect URI.
3. Paste your client ID and client secret into Tether.
4. Sign in with the same Google account from inside Obsidian.
5. Choose a Google Drive folder for Tether to use.
6. Tether creates a vault-named folder inside that Drive folder and keeps both sides in sync.

## Installation

### Community Plugins

Once Tether is approved in the Obsidian Community Plugins directory:

1. Open `Settings -> Community plugins`.
2. Select `Browse` and search for `Tether`.
3. Install the plugin and enable it.

### Manual installation

Until the community listing is live, you can install Tether manually:

1. Download `main.js`, `manifest.json`, and `styles.css` from the latest release.
2. Create the folder `.obsidian/plugins/tether/` inside your vault.
3. Copy the three files into that folder.
4. Reload Obsidian.
5. Enable `Tether` under `Settings -> Community plugins`.

## Quick start

1. Open the Tether settings tab in Obsidian.
2. Create your own Google Cloud credentials in Personal mode using `Open Guide` or the [walkthrough below](#full-google-cloud-setup).
3. Paste your `Client ID` and `Client Secret`, then select `Continue`.
4. Select `Open Login Page` and sign in with the Google account that created the Personal mode app.
5. Paste the full URL from Tether's callback page into `Authorization URL` and select `Verify Login`.
6. Choose the Google Drive folder you want Tether to use.
7. Tether starts an initial push after folder selection. When Obsidian opens later, Tether pulls Drive changes first, and the interval timer pushes local changes.

## iOS setup

If you already have Tether working on another device, the easiest iOS setup is to transfer the entire vault locally instead of configuring everything again on the phone or iPad.

1. From a device where Tether is already working, send or AirDrop the full vault to the iOS device.
2. Make sure the transfer includes the `.obsidian` folder so the plugin settings come with it.
3. In the Files app, move the vault into the Obsidian folder on the iOS device.
4. Open that vault in Obsidian.
5. Tether should continue from the existing setup. If Google asks you to authenticate again, open Tether settings and sign in again.

## Commands

- `Run Tether Push Sync`
- `Pull from Google Drive`
- `Push to Google Drive`
- `Stop Tether Auto Sync`
- `Resume Tether Auto Sync`
- `Open Sync Status Sidebar`

## Sync behavior

### Handwriting by Alan

Tether includes the hidden `.handwriting` folder and its JSON files in vault sync. Keep the note's `handwriting-page-id` property intact: it links the note to its ink.

In the Markdown editor, Tether preserves the text width and font size recorded by most of the note's anchored strokes. This keeps Handwriting's line anchors usable when a phone note opens on a wider desktop. Handwritten notes can therefore have a narrower text column than ordinary notes. Custom ink folders configured in Handwriting are supported.

This is an editor layout workaround, not a conversion of the ink. It leaves stroke coordinates unchanged. Reading mode uses Handwriting's separate renderer and is not covered. Notes with mixed writing layouts, different fonts/themes, or unanchored older ink may still need adjustment. Use the editor for the verified alignment behavior, and keep matching themes/fonts across devices.

### General behavior

- Tether syncs Markdown notes, attachments, nested folders, and the `.obsidian` folder.
- Tether creates a dedicated vault folder inside the Google Drive folder you select.
- Initial setup pushes your local vault into the selected Google Drive folder.
- Startup sync pulls Google Drive changes when Obsidian opens, which helps devices catch up after being unused for days.
- After a plugin update, Tether also pulls Google Drive changes on load so the local vault matches the remote before interval pushes resume.
- Interval sync pushes local changes to Google Drive.
- Stop Auto Sync pauses startup and interval syncing; manual Pull and Push remain available.
- Pull replaces local files with the Google Drive version, while deferring open or recently edited local files.
- If a previous pull saved an empty duplicate Drive vault root, Pull looks for a non-empty matching vault folder and switches back to it before downloading.
- Pull mirrors remote deletions locally. Push inventories the actual Drive vault and removes non-excluded cloud items that no longer exist locally, including older items missing from the local sync-state file.
- Pull refuses to delete the local vault when the Drive vault root looks empty or completely mismatched. Push refuses remote deletion when the local vault scan is empty.
- If a startup/manual pull or manual push would delete most existing items, Tether asks for confirmation before continuing. This lets a confirmed manual push mirror a complete local restructure; background sync still pauses large deletion batches.
- Push updates existing Google Drive files so Drive keeps revisions instead of creating duplicate sibling files.
- Tether prevents parallel workers and retrying requests from creating multiple Drive folders for the same vault path.
- When Tether encounters duplicate same-name folders, it recursively moves their contents into one canonical folder and moves each empty duplicate folder to Drive Trash.
- Byte-identical duplicate files are moved to Drive Trash. Differing same-name files are both preserved, with the extra copy renamed using a `Tether conflict` suffix.
- Mobile pulls process downloads one at a time, use low-memory byte ranges for large media, yield regularly to Obsidian, release completed Drive listings and file buffers promptly, and reduce full-state rewrites during large batches.
- Tether excludes `.git`, `.codex-worktrees`, `.trash`, `node_modules`, `.venv` / `venv`, `__pycache__`, common build folders (`.next`, `dist`, `build`, `target`), and its own sync state file at `.obsidian/gdrive-sync.json`.

## Compatibility

- Minimum Obsidian version: `0.15.0`
- Plugin id: `tether`
- Manifest setting: `isDesktopOnly: false`
- Designed for desktop and mobile-compatible Obsidian environments.
- Sync and auth network calls use Obsidian's `requestUrl` API and avoid Node/Electron-only APIs in the mobile path.
- Sign-in opens Google in the system browser and redirects to Tether's GitHub Pages callback page. Copy the returned URL back into Obsidian to finish login.

## Privacy, security, and disclosures

- Tether requires a Google account and your own Google Cloud project.
- Tether does not ship with shared Google credentials.
- Tether connects to Google OAuth and Google Drive APIs.
- Tether requests these Google scopes: `https://www.googleapis.com/auth/drive`, `https://www.googleapis.com/auth/drive.metadata.readonly`, `openid`, and `email`.
- Tether stores your access token, refresh token, selected folder, and plugin settings in local Obsidian plugin data.
- Tether stores sync state in `.obsidian/gdrive-sync.json`.
- Tether reads and writes files in your vault, including `.obsidian`, in order to synchronize content.
- No ads, telemetry, or third-party analytics are used in the current plugin code.
- Tether is not affiliated with Google or Obsidian.

### Disclosures

- Plugin might make requests to 5 external domains: `accounts.google.com`, `oauth2.googleapis.com`, `llewellyn500.github.io`, `raw.githubusercontent.com`, and `www.googleapis.com`.
- Clipboard access: reads or writes the system clipboard, which may expose content the user copied from outside Obsidian.
- Found `atob()`/`btoa()` base64 calls (2 total), which may be used to obscure strings.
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

4. Create the client. Save the `Client ID` and `Client Secret` before closing the dialog.

### 2. Enable the Google Drive API

1. Select the same project in Google Cloud Console.
2. Open `APIs & Services` → `Library`, search for `Google Drive API`, and select `Enable`.

### 3. Connect Tether

1. In Obsidian, open Tether settings, paste your `Client ID` and `Client Secret`, and select `Continue`.
2. Select `Open Login Page`, sign in with the Google account that created the Personal mode app, and grant the requested Drive permissions.
3. Copy the full URL shown on Tether's callback page, paste it into `Authorization URL`, and select `Verify Login`.

### 4. Choose a sync folder

1. Select `Select Folder`.
2. Pick an existing Google Drive folder or create a new one.
3. Tether will create a subfolder named after your vault inside that folder.

### If you already have an External project

You can keep using your current project, credentials, and billing setup. To remove the warning on that project, submit Tether's Drive permissions for review in Google Auth Platform → Verification Center. [Google's verification guide](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification)

Google sets Personal mode when you create a project. If you prefer this route, create a separate Personal mode project alongside your External project. In Tether, select `Log Out` if you're signed in, then select `Edit Keys`, paste the new credentials, and sign in with the Google account that created the Personal mode app. Repeat on every device or vault that uses the old credentials.

### Troubleshooting folder picker 403 errors

If login succeeds but `Select Folder` fails with `Google Drive API Error` or `status 403`, check these items in the same Google Cloud project that owns your OAuth client:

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
