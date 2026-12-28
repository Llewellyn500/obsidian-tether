import { App, Modal, Notice, Setting } from 'obsidian';

export function requestVaultPassphrase(app: App, creating: boolean): Promise<string> {
	return new Promise((resolve, reject) => {
		const modal = new Modal(app);
		modal.contentEl.addClass('tether-encryption-modal');
		let finished = false;
		modal.contentEl.createEl('h3', { text: creating ? 'Create encrypted vault' : 'Unlock encrypted vault' });
		modal.contentEl.createEl('p', { text: creating
			? 'Your file contents will be encrypted before reaching Drive. File names, folder names and approximate sizes remain visible. Your local vault stays readable.'
			: 'Enter the passphrase used when this vault was created. It unlocks sync for this Obsidian session, not the local files.' });
		if (creating) modal.contentEl.createEl('p', { text: 'Save this passphrase somewhere safe. Tether cannot recover it, and losing it means losing access to the encrypted Drive copies.' });
		const field = modal.contentEl.createEl('input', { attr: { type: 'password', placeholder: 'Passphrase', 'aria-label': 'Vault passphrase', autocomplete: creating ? 'new-password' : 'current-password' } });
		const confirmation = creating ? modal.contentEl.createEl('input', { attr: { type: 'password', placeholder: 'Repeat passphrase', 'aria-label': 'Repeat vault passphrase', autocomplete: 'new-password' } }) : undefined;
		function submit() {
			if (!field.value || (creating && field.value.length < 12)) { new Notice('Use a passphrase of at least 12 characters.'); return; }
			if (creating && field.value !== confirmation?.value) { new Notice('Passphrases do not match.'); return; }
			const passphrase = field.value;
			field.value = ''; if (confirmation) confirmation.value = '';
			finished = true; modal.close(); resolve(passphrase);
		}
		new Setting(modal.contentEl)
			.addButton(b => b.setButtonText('Cancel').onClick(() => modal.close()))
			.addButton(b => b.setButtonText(creating ? 'Create encrypted vault' : 'Unlock').setCta().onClick(submit));
		modal.onClose = () => {
			field.value = ''; if (confirmation) confirmation.value = '';
			if (!finished) reject(new Error('Encrypted vault setup cancelled.'));
		};
		modal.open();
		field.focus();
	});
}
