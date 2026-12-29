# Optional encrypted vaults (beta)

Tether can encrypt file contents on your device before uploading them to Google Drive. The regular sync mode has not changed.

## Set up

1. Back up your existing vault. Try encryption with a separate disposable vault and Google Drive folder first.
2. Under Tether → Your vault, choose **Start a new encrypted vault**. Select a parent folder that does not already contain a vault with this name.
3. Enter a strong, unique passphrase twice. Store it safely in a password manager. It cannot be recovered by Tether or Google.
4. On another device, install the compatible Tether build, create/open an empty local vault, sign in, choose **Use an existing vault**, select that exact Drive folder, and enter the same passphrase.
5. After you connect a device with the correct passphrase, Tether remembers a non-extractable derived key in the app profile's IndexedDB (not in the vault, plugin settings, or Google Drive). Sync resumes without a password on normal restarts. If a device has no saved key, enter the password once in Tether settings to establish trust. If app data is cleared or the device cannot store the key, only cloud sync waits for the password; local notes remain usable. Anyone with access to this app profile may use its saved key, so secure your device. The passphrase itself is never saved.

### Lock or unlock an existing vault

In Tether > Your vault, once the vault is connected and fully synced:

- **Lock vault:** enter (or create) an encryption password to encrypt all current files in your linked Google Drive vault, including files that were already there.
- **Unlock vault:** enter the original password and confirm that you want readable files in Google Drive again. Tether decrypts and rewrites all current files. This is different from entering your password to sync while Drive remains encrypted.
- Drive keeps the same folder and file IDs. The contents are downloaded and uploaded in bounded chunks, and local notes remain readable. Large vaults require substantial time, upload bandwidth and download bandwidth.
- Back up the vault and close Obsidian on every other linked device before starting. Do not edit that folder directly in Drive. Conversion blocks regular sync while in progress. Tether converts up to three files at once on desktop and two on mobile, with bounded chunks and rate-limit/data-saver backoff. Pause safely and choose **Resume** to continue from the verified completed files. After an unexpected close, it automatically resumes an already-confirmed conversion on the initiating device if its key is available. The partial files restart with fresh encrypted revision keys rather than risking nonce reuse; completed files are never uploaded again. If the key is unavailable, select **Resume** with the original password. If another device changed encryption mode, use **Check Drive** in the vault settings before syncing. Conversion requires supported, verifiable binary files; native Google Docs and shortcuts must be moved outside the vault.
- Previous Drive revisions and independent backups are retained and are **not** retroactively encrypted or decrypted. In particular, plaintext versions previously uploaded to Google can remain readable. Locking the current vault is not a way to revoke prior access. Older readable versions can still be previewed without decrypting the vault. For an encrypted historical version in a now-readable vault, Tether uses the original key (requesting the password if needed) without changing current Drive encryption. Do not treat this as full historical-data erasure.

## What encryption protects

- File bytes are protected by AES-256-GCM before transfer to Drive. Each upload uses a fresh random 128-bit per-revision salt, HKDF-SHA-256 derived key and unique record counters. A separate header authenticates plaintext length and SHA-256; both are encrypted in Drive metadata. File identity and record number are authenticated as additional data. PBKDF2-SHA-256 with 600,000 iterations and a random vault salt derives the vault key once per unlock. The non-secret salt, protocol version and keyed verifier are in the root folder properties.
- File contents, including attachments, are encrypted on Drive; names, folder structure, account, approximate sizes, modification times and traffic patterns remain visible. Local vaults, temporary files, caches, and decrypted conflict previews remain readable on your device. Other installed plugins with vault access can read those files. HTTPS and Google Drive access controls are still used.
- Do not edit encrypted files directly in Google Drive or sync that remote folder with another tool. Drive previews will not display the original content. Tether v2.0.5 refuses the distinct encrypted vault protocol. Older, pre-v2 installations must not be connected to it.
- A wrong passphrase or unauthenticated ciphertext is rejected. This is not a defense against a cloud provider deleting, hiding, or replaying old valid data; keep an independent backup. The new format is not independently security-audited.

## Transfer behavior

The codec uses bounded authenticated records and maps existing download ranges to encrypted ranges. Normal parallel file workers still apply. A new encrypted upload starts a new session/key if interrupted, rather than reusing a key/nonce across uncertain content. In-process network retries resend the same ciphertext. Encrypted downloads can use Tether's existing verified partial-download checkpoints; adapters without bounded reads/append support still have their existing memory limitations. The existing unencrypted resumable upload behavior is unchanged.

Version history handles readable and encrypted revisions separately. The current head continues to follow the vault's encryption mode. Historical readable versions are identified as such; encrypted versions must authenticate with the original key before opening. Google Drive revision retention rules still apply.

Optional encryption is available in Tether 2.1 as a beta feature. Automated tests cover the encrypted format, conversion recovery, history and simulated Drive requests. The maintainer tested the desktop preview; independent cryptographic review and broader Android/iOS and large-transfer testing remain outstanding. Keep independent backups.
