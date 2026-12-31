import { App, Modal } from 'obsidian';

// Used before syncing additional third-party data. Dismissal is not consent.
export function renderOtherPluginDataConsent(parent: HTMLElement, choose: (enabled: boolean) => void) {
	parent.createEl('h3', { text: 'Sync other plugin settings?' });
	parent.createEl('p', { text: 'Keep more plugin settings in sync across your devices. Other plugins may store sign-in tokens, API keys or device-specific information in their data.json files. These can be copied to Google Drive and other devices that enable this option. Review your plugins before continuing. Tether credentials, workspace layouts and backups remain excluded.' });
	const label = parent.createEl('label', { cls: 'tether-picker-plugin-data' });
	const toggle = label.createEl('input', { cls: 'tether-other-plugin-consent-toggle', attr: { type: 'checkbox', 'aria-label': 'Sync other plugin settings' } });
	toggle.checked = true;
	label.createEl('span', { text: 'Sync other plugin settings' });
	const buttons = parent.createDiv({ cls: 'tether-picker-actions' });
	buttons.createEl('button', { text: 'Keep off' }).onClickEvent(() => choose(false));
	buttons.createEl('button', { text: 'Continue', cls: 'mod-cta' }).onClickEvent(() => choose(toggle.checked));
}

export function requestOtherPluginDataConsent(app: App): Promise<boolean | undefined> {
	return new Promise(resolve => {
		const modal = new Modal(app);
		let choice: boolean | undefined;
		renderOtherPluginDataConsent(modal.contentEl, enabled => {
			choice = enabled;
			modal.close();
		});
		modal.onClose = () => resolve(choice);
		modal.open();
	});
}
