import { App, Modal, Notice, Setting } from 'obsidian';

export function addPassphraseVisibility(parent: HTMLElement, fields: HTMLInputElement[]) {
	let visible = false;
	const button = parent.createEl('button', { cls: 'tether-passphrase-visibility', text: 'Show password', attr: { type: 'button', 'aria-pressed': 'false' } });
	button.addEventListener('click', () => {
		visible = !visible;
		for (const field of fields) field.type = visible ? 'text' : 'password';
		button.setText(visible ? 'Hide password' : 'Show password');
		button.setAttribute('aria-pressed', String(visible));
	});
	return button;
}

export function requestVaultPassphrase(app: App, creating: boolean, conversion?: 'encrypt' | 'decrypt'): Promise<string> {
	return new Promise((resolve, reject) => {
		const modal = new Modal(app);
		modal.contentEl.addClass('tether-encryption-modal');
		let finished = false;
		modal.contentEl.createEl('h3', { text: conversion === 'encrypt' ? 'Lock Drive vault' : conversion === 'decrypt' ? 'Unlock Drive vault' : creating ? 'Create encrypted vault' : 'Enter vault password' });
		modal.contentEl.createEl('p', { text: creating
			? 'Your file contents will be encrypted before reaching Drive. File names, folder names and approximate sizes remain visible. Your local vault stays readable.'
			: 'Enter the passphrase used when this vault was created. The password is used on this device. Your local files remain readable.' });
		if (creating) modal.contentEl.createEl('p', { text: 'Save this passphrase somewhere safe. Tether cannot recover it, and losing it means losing access to the encrypted Drive copies.' });
		const field = modal.contentEl.createEl('input', { attr: { type: 'password', placeholder: 'Passphrase', spellcheck: 'false', autocapitalize: 'none', autocorrect: 'off', 'aria-label': 'Vault passphrase', autocomplete: creating ? 'new-password' : 'current-password' } });
		const confirmation = creating ? modal.contentEl.createEl('input', { attr: { type: 'password', placeholder: 'Repeat passphrase', spellcheck: 'false', autocapitalize: 'none', autocorrect: 'off', 'aria-label': 'Repeat vault passphrase', autocomplete: 'new-password' } }) : undefined;
		addPassphraseVisibility(modal.contentEl, confirmation ? [field, confirmation] : [field]);
		function submit() {
			if (!field.value || (creating && field.value.length < 12)) { new Notice('Use a passphrase of at least 12 characters.'); return; }
			if (creating && field.value !== confirmation?.value) { new Notice('Passphrases do not match.'); return; }
			const passphrase = field.value;
			field.value = ''; if (confirmation) confirmation.value = '';
			finished = true; modal.close(); resolve(passphrase);
		}
		new Setting(modal.contentEl)
			.addButton(b => b.setButtonText('Cancel').onClick(() => modal.close()))
			.addButton(b => b.setButtonText(conversion === 'encrypt' ? 'Encrypt' : conversion === 'decrypt' ? 'Decrypt' : creating ? 'Create encrypted vault' : 'Continue').setCta().onClick(submit));
		modal.onClose = () => {
			field.value = ''; if (confirmation) confirmation.value = '';
			if (!finished) reject(new Error('Encrypted vault setup cancelled.'));
		};
		modal.open();
		field.focus();
	});
}

/**
 * A startup UI gate, not local disk encryption. Ordinary Obsidian input is
 * blocked while this modal is open; the key is verified before it can close.
 */
export class StartupVaultGate extends Modal {
	private released = false;
	private checking = false;
	private workspace?: HTMLElement;
	private originalInert = false;

	constructor(app: App, private verify: (password: string) => Promise<void>) { super(app); }

	onOpen() {
		this.contentEl.empty();
		this.containerEl?.addClass('tether-startup-gate-container');
		this.modalEl?.addClass('tether-startup-gate');
		this.contentEl.addClass('tether-encryption-modal');
		const workspace = this.app.workspace?.containerEl;
		// The modal must remain interactive. Do not inert an ancestor of it.
		if (workspace && !workspace.contains(this.containerEl)) {
			this.workspace = workspace;
			this.originalInert = workspace.inert;
			workspace.inert = true;
		}
		this.shouldRestoreSelection = false;
		this.contentEl.createEl('h2', { text: 'Unlock vault on this device' });
		this.contentEl.createEl('p', { text: 'Enter your vault password to continue using Obsidian. Your files in Drive will stay encrypted.' });
		const field = this.contentEl.createEl('input', { attr: { type: 'password', placeholder: 'Passphrase', 'aria-label': 'Vault passphrase', autocomplete: 'current-password', spellcheck: 'false', autocapitalize: 'none', autocorrect: 'off' } });
		addPassphraseVisibility(this.contentEl, [field]);
		const status = this.contentEl.createEl('p', { cls: 'tether-startup-message', attr: { role: 'status', 'aria-live': 'polite' } });
		const button = this.contentEl.createEl('button', { cls: 'mod-cta tether-startup-submit', text: 'Unlock' });
		this.contentEl.createEl('p', { cls: 'tether-history-muted', text: 'This prompt protects access within Obsidian. Local notes are still readable on disk. You can close Obsidian without unlocking.' });
		const submit = async () => {
			if (this.released || this.checking) return;
			if (!field.value) { status.setText('Enter your password.'); field.focus(); return; }
			this.checking = true; button.disabled = true; field.disabled = true;
			status.setText('Checking password...');
			const password = field.value;
			field.value = '';
			try {
				await this.verify(password);
				if (!this.released) this.release();
			} catch (error) {
				if (this.released) return;
				status.setText(error instanceof Error ? error.message : 'Unable to unlock vault.');
				field.disabled = false; button.disabled = false; field.focus();
			} finally { this.checking = false; }
		};
		button.addEventListener('click', () => { void submit(); });
		field.addEventListener('keydown', event => {
			if (event.key === 'Enter') { event.preventDefault(); void submit(); }
		});
		field.focus();
	}

	// Covers the standard Escape, backdrop, close button and mobile dismissal.
	// Plugin unload intentionally releases it; do not trap a closed vault.
	close() { if (this.released) super.close(); }
	release() {
		if (this.released) return;
		this.released = true;
		this.restoreWorkspace();
		this.close();
	}
	private restoreWorkspace() {
		if (this.workspace) this.workspace.inert = this.originalInert;
		this.workspace = undefined;
	}
	onClose() {
		this.restoreWorkspace();
		this.contentEl.empty();
		// Some platform-specific dismissal paths may bypass close().
		// Reopen unless the password was accepted or the plugin unloaded.
		if (!this.released) window.setTimeout(() => { if (!this.released) this.open(); }, 0);
	}
}
