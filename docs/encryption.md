# Optional encrypted vaults (experimental branch)

Tether can encrypt file contents on your device before uploading them to Google Drive. The regular sync mode has not changed.

## Set up

1. Back up your existing vault. Test this preview on a separate disposable vault and Google Drive folder first.
2. Under Tether → Your vault, choose **Start a new encrypted vault**. Select a parent folder that does not already contain a vault with this name.
3. Enter a strong, unique passphrase twice. Store it safely in a password manager. It cannot be recovered by Tether or Google.
4. On another device, install the compatible Tether build, create/open an empty local vault, sign in, choose **Use an existing vault**, select that exact Drive folder, and enter the same passphrase.
5. After restarting Obsidian, select **Unlock** in Tether settings. Sync resumes automatically. The passphrase is not stored in plugin settings or synced. **Lock sync** stops new encrypted sync passes, but does not lock your local files.

### Moving an existing vault

This preview deliberately does not encrypt an existing Drive vault in place. To move your notes, first make an independent backup, copy your notes and attachments into a fresh local vault (do not copy device-specific Tether settings or indexes), then create a new encrypted vault in a separate Drive folder. Verify restoration on a second device before deciding what to do with the old unencrypted copy. Old Drive revisions or other backups are not retroactively encrypted. Tether never deletes the old vault as part of this workflow.

## What encryption protects

- File bytes are protected by AES-256-GCM before transfer to Drive. Each upload uses a fresh random 128-bit per-revision salt, HKDF-SHA-256 derived key and unique record counters. A separate header authenticates plaintext length and SHA-256; both are encrypted in Drive metadata. File identity and record number are authenticated as additional data. PBKDF2-SHA-256 with 600,000 iterations and a random vault salt derives the vault key once per unlock. The non-secret salt, protocol version and keyed verifier are in the root folder properties.
- File contents, including attachments, are encrypted on Drive; names, folder structure, account, approximate sizes, modification times and traffic patterns remain visible. Local vaults, temporary files, caches, and decrypted conflict previews remain readable on your device. Other installed plugins with vault access can read those files. HTTPS and Google Drive access controls are still used.
- Do not edit encrypted files directly in Google Drive or sync that remote folder with another tool. Drive previews will not display the original content. Tether v2.0.5 refuses the distinct encrypted vault protocol. Older, pre-v2 installations must not be connected to it.
- A wrong passphrase or unauthenticated ciphertext is rejected. This is not a defense against a cloud provider deleting, hiding, or replaying old valid data; keep an independent backup. The new format is not independently security-audited.

## Transfer behavior

The codec uses bounded authenticated records and maps existing download ranges to encrypted ranges. Normal parallel file workers still apply. A new encrypted upload starts a new session/key if interrupted, rather than reusing a key/nonce across uncertain content. In-process network retries resend the same ciphertext. Encrypted downloads can use Tether's existing verified partial-download checkpoints; adapters without bounded reads/append support still have their existing memory limitations. The existing unencrypted resumable upload behavior is unchanged.

Version history operates on the encrypted Drive revisions and decrypts a selected revision only on your unlocked device. Google Drive revision retention rules still apply.

This is a feature-branch preview, not a published release. The automated tests use disposable vaults with simulated Drive requests; actual Android/iOS WebView and Google Drive integration, large transfers, and independent crypto review are required before broad release.
