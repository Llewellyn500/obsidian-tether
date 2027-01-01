<div align="center">

# Tether

**Your Obsidian vault, on all your devices.**

A free, open-source sync plugin for Obsidian that uses your own Google Drive.
Sync your notes, folders and attachments without an additional Tether subscription or a separate Tether storage server.

[![Latest release](https://img.shields.io/github/v/release/Llewellyn500/obsidian-tether?label=release&color=7c3aed)](https://github.com/Llewellyn500/obsidian-tether/releases/latest)
[![Release workflow](https://github.com/Llewellyn500/obsidian-tether/actions/workflows/release.yml/badge.svg)](https://github.com/Llewellyn500/obsidian-tether/actions/workflows/release.yml)
[![MIT License](https://img.shields.io/badge/license-MIT-7c3aed)](LICENSE)
[![Obsidian](https://img.shields.io/badge/Obsidian-desktop%20%26%20mobile-7c3aed)](#compatibility)

[Download](https://github.com/Llewellyn500/obsidian-tether/releases/latest) · [Setup guide](https://llewellyn500.github.io/obsidian-tether/setup.html) · [What's new](RELEASE_NOTES.md) · [Report an issue](https://github.com/Llewellyn500/obsidian-tether/issues)

</div>

## What's new in Tether 2.1

- **Optional Drive encryption (beta).** Encrypt current file contents before uploading them to Drive, or lock an existing vault. Trusted devices remember their encryption key. [How it works and what it protects](docs/encryption.md).
- **Version history.** Open earlier synced versions directly from a file's menu, compare changes, restore a note or save a separate copy. [History and Drive retention limits](docs/version-history.md).
- **Simpler Google sign-in.** Import your OAuth credentials file, reuse credentials on another device, and return from the browser to Obsidian. Manual callback remains available.

> [!IMPORTANT]
> Back up your vault and update Tether on every connected device before enabling encryption. Local files, file names and previous readable Drive revisions are not encrypted. Encryption is optional and has not received an independent security audit.

## What Tether does

- **Automatic two-way sync.** Edit your notes as usual. Tether checks changes and syncs in the background while Obsidian is open.
- **Your own cloud storage.** Files go straight between your device and your Google Drive folder.
- **Easy setup on another device.** Start with an empty vault and download your existing notes, even if the local vault has a different name.
- **Works offline.** Your local changes are saved and queued until you reconnect.
- **Faster transfers.** Files sync in parallel, and supported interrupted large transfers can resume.
- **Conflict resolution.** Separate Markdown edits can merge automatically. Compare and choose between conflicting versions when needed.
- **Clear progress.** See what is syncing, what is pending and what needs your attention in the Tether sidebar.

<p align="center">
  <img src="images/tether-desktop.png" alt="Tether sidebar in Obsidian on desktop, showing an up-to-date vault" width="72%">
  <img src="images/tether-mobile.png" alt="Tether sidebar on Android, showing an up-to-date vault" width="23%">
</p>
<p align="center"><em>Tether running in Obsidian on desktop and Android.</em></p>

<details>
<summary>See the settings on desktop and mobile</summary>
<p align="center">
  <img src="images/tether-desktop-settings.png" alt="Tether desktop settings with automatic sync enabled" width="65%">
  <img src="images/tether-mobile-settings.png" alt="Tether mobile settings with automatic sync enabled" width="29%">
</p>
</details>

## Get started

### 1. Install Tether

**Community plugins:** open Obsidian's **Settings > Community plugins > Browse**, search for Tether, then install and enable it.

**Manual installation:**

1. Download `main.js`, `manifest.json` and `styles.css` from the [latest release](https://github.com/Llewellyn500/obsidian-tether/releases/latest).
2. Inside your Obsidian vault, create a folder at `.obsidian/plugins/tether/`.
3. Put the three files in that folder, restart Obsidian and enable Tether in Community plugins.

### 2. Connect your Google Drive

You'll need a Google account and your own Google Cloud OAuth client. Setting this up once lets you use the same credentials on your other devices.

1. Open **Tether** in Obsidian settings.
2. Select **Open Guide** and follow the Google Cloud Personal mode instructions.
3. Select **Import JSON** with the downloaded Google OAuth credentials file, or enter your Client ID and Client Secret.
4. Select **Sign in with Google** and grant Drive access.
5. Select **Open in Obsidian** on the callback page. If the browser cannot return to Obsidian, copy the callback URL, paste it into **Authorization URL**, and select **Verify Login**.

On your other devices, use **Copy credentials** and **Paste credentials** to reuse your private OAuth client without creating a new project. Each device signs in independently.

[Follow the step-by-step Google Cloud setup](https://llewellyn500.github.io/obsidian-tether/setup.html) if you're doing this for the first time. The [detailed user guide](USER_GUIDE.md#full-google-cloud-setup) also explains older External projects and permission errors.

### 3. Choose your vault

| Starting point | What to do |
| --- | --- |
| **Your first device** | Select **Create vault** and choose a parent folder in Drive. Tether creates a folder for your local vault. |
| **Another device** | Create an empty Obsidian vault, install Tether and sign in. Select **Choose vault**, open the existing Drive vault and choose **Use this vault**. Tether downloads the contents. |
| **A vault you already copied** | Link it to its existing Drive folder. Matching files need no upload; different copies are protected for review. |

Open the Tether sidebar and wait until it says **Up to date** before switching devices. After restoring an existing vault, close and reopen Obsidian when prompted so restored settings take effect. No manual copying or renaming of an existing Drive vault is needed.

> [!IMPORTANT]
> Upgrading from Tether 1.x? Back up your vault, pause sync and update all your devices to the latest version before resuming. Older versions can overwrite files. See the [upgrade guide](USER_GUIDE.md#upgrading-an-existing-vault).

## How syncing works

| When you... | Tether... |
| --- | --- |
| Edit a note | Queues the change shortly after you stop typing. |
| Reopen Obsidian or reconnect | Checks Drive and syncs outstanding changes. |
| Edit offline | Keeps changes locally and retries later. |
| Edit the same note on two devices | Merges independent edits where it can safely do so; otherwise keeps both versions for review. |
| Rename or move a file | Updates the same Drive file rather than creating a fresh copy. |
| Delete a synced file | Uses trash and protects conflicting edits. |

Tether uses incremental Drive checks after initial setup. It isn't a live collaborative editor, and timing depends on your connection and Google Drive. On mobile, keep Obsidian open while restoring or transferring files. Suspended apps catch up when reopened.

If you see a conflict, open **Conflicts** in the sidebar. Compare the changed lines or read the full notes, then choose **Keep device copy**, **Keep Drive copy**, or **Save merged note**. Tether saves your choice and removes unedited recovery copies only after verifying the result.

[Read more about sync, large files, conflicts and recovery](USER_GUIDE.md#how-sync-works).

## Compatibility

- Obsidian **0.15.0 or later**.
- Designed for desktop and mobile Obsidian (Windows, macOS, Linux, Android and iOS). Platform-specific behaviour and transfer speeds may vary.
- Google Drive storage and API limits still apply. Large files have no fixed Tether size cap, but some mobile devices need enough free memory for whole-file reads or writes.
- Syncs Homepage dashboard settings and Iconize folder icon assignments. Additional plugin settings are optional under Tether Settings. Enabled by default; turning it off moves additional plugin settings to Drive Trash, keeps local files, and stops their sync across updated devices. No setup or upgrade prompts. Update all devices before turning it off; older versions cannot sync a vault after it is disabled.
- Supports Handwriting's ink files and editor alignment. [Learn more about Handwriting support](USER_GUIDE.md#handwriting-by-alan).

## Privacy and permissions

Your notes are not sent to a Tether server. Tether uses Google OAuth and Drive APIs directly, with your own Google Cloud credentials. In regular mode Google stores readable file contents. In the optional encrypted vault mode, Tether encrypts file contents before uploading them; Google can still see names, folders, approximate sizes and times. Local files remain readable. [Encryption and migration details](docs/encryption.md).

Tether requests Drive access to manage the selected vault and uses your local Obsidian settings to store credentials and sync state. It filters Drive changes to your linked vault, skips its own configuration and other excluded files, and does not include ads or analytics in the plugin. Protect your devices and keep independent backups.

- [Privacy policy](https://llewellyn500.github.io/obsidian-tether/privacy.html)
- [Terms](https://llewellyn500.github.io/obsidian-tether/terms.html)
- [Full permissions, disclosures and excluded files](USER_GUIDE.md#privacy-security-and-disclosures)

## Need help?

- [Setup and troubleshooting](USER_GUIDE.md)
- [Report a bug or suggest a feature](https://github.com/Llewellyn500/obsidian-tether/issues)
- [See what's changed](RELEASE_NOTES.md)

If you're reporting a sync issue, include your Obsidian and Tether versions, platform, and the problem shown in the Tether sidebar. Never share login credentials, callback URLs or private vault contents.

---

<div align="center">

Made by [Llewellyn Paintsil](https://github.com/Llewellyn500) · [MIT license](LICENSE)

Tether is independent of Obsidian and Google.

</div>
