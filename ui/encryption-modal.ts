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

export function requestVaultPassphrase(app: App, creating: boolean, conversion?: 'encrypt' | 'decrypt' | 'history'): Promise<string> {
	return new Promise((resolve, reject) => {
		const modal = new Modal(app);
		modal.contentEl.addClass('tether-encryption-modal');
		let finished = false;
		modal.contentEl.createEl('h3', { text: conversion === 'encrypt' ? 'Lock Drive vault' : conversion === 'decrypt' ? 'Unlock Drive vault' : conversion === 'history' ? 'Open encrypted version' : creating ? 'Create encrypted vault' : 'Enter vault password' });
		modal.contentEl.createEl('p', { text: creating
			? 'Your file contents will be encrypted before reaching Drive. File names, folder names and approximate sizes remain visible. Your local vault stays readable. Tether remembers the encryption key on this device.'
			: conversion === 'decrypt' ? 'Enter the original passphrase to decrypt the current Drive files. Your local files stay readable.' : conversion === 'history' ? 'Enter the original vault password to view this encrypted version. Current Drive files will not be changed.' : 'Enter the passphrase used when this vault was created. Tether remembers the encryption key on this device for automatic sync. Your local files stay readable.' });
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
