// Guarded vaults use a newer root protocol so old clients cannot mistake
// removal of cloud-only plugin backups for deletion of their local files.
export const PLAIN_PROTOCOL = '2';
export const ENCRYPTED_PROTOCOL = '3';
export const GUARDED_PLAIN_PROTOCOL = '5';
export const GUARDED_ENCRYPTED_PROTOCOL = '6';

export const isPlainVaultProtocol = (protocol?: string) => protocol === PLAIN_PROTOCOL || protocol === GUARDED_PLAIN_PROTOCOL;
export const isEncryptedVaultProtocol = (protocol?: string) => protocol === ENCRYPTED_PROTOCOL || protocol === GUARDED_ENCRYPTED_PROTOCOL;
export const isGuardedVaultProtocol = (protocol?: string) => protocol === GUARDED_PLAIN_PROTOCOL || protocol === GUARDED_ENCRYPTED_PROTOCOL;
export const stableVaultProtocol = (encrypted: boolean, guarded: boolean) =>
	guarded ? (encrypted ? GUARDED_ENCRYPTED_PROTOCOL : GUARDED_PLAIN_PROTOCOL) : (encrypted ? ENCRYPTED_PROTOCOL : PLAIN_PROTOCOL);
