import { App, Modal, Setting, Notice } from 'obsidian';
import { GoogleDriveApiError, GoogleDriveClient, DriveFile } from '../sync/gdrive';

export class FolderSuggestModal extends Modal {
	client: GoogleDriveClient;
	onSelect: (folder: DriveFile, otherPluginData: boolean) => Promise<void> | void;
	private otherPluginData: boolean;
	private selecting = false;
	currentFolderId: string = 'root';
	currentFolderName: string = 'My Drive';
	pathStack: { id: string, name: string }[] = [];

	constructor(app: App, client: GoogleDriveClient, onSelect: (folder: DriveFile, otherPluginData: boolean) => Promise<void> | void, private mode: 'new' | 'existing' = 'new', initialOtherPluginData = true) {
		super(app);
		this.client = client;
		this.onSelect = onSelect;
		this.otherPluginData = initialOtherPluginData;
	}

	async onOpen() {
		await this.render();
	}

	async render() {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl('h2', { text: this.mode === 'existing' ? 'Choose your Drive vault' : 'Choose where to store your vault' });
		contentEl.createEl('p', { text: this.mode === 'existing' ? 'Open the folder that contains your notes, then select it. Tether will use this exact folder, not create another one.' : 'Choose a parent folder. Tether will create a new subfolder named after your local vault.' });
		// Each connection starts with an independent preference. The disclosure
		// is visible before the user can confirm a folder (no sync starts here).
		const preferences = contentEl.createDiv({ cls: 'tether-picker-preferences' });
		const label = preferences.createEl('label', { cls: 'tether-picker-plugin-data' });
		const toggle = label.createEl('input', { cls: 'tether-picker-plugin-data-toggle', attr: { type: 'checkbox', 'aria-label': 'Sync other plugin settings', 'aria-describedby': 'tether-picker-plugin-data-warning' } });
		toggle.checked = this.otherPluginData;
		label.createEl('span', { text: 'Sync other plugin settings' });
		toggle.addEventListener('change', () => { this.otherPluginData = toggle.checked; });
		preferences.createEl('p', { text: 'Other plugins can store sign-in tokens, API keys and device-specific settings in data.json. With this enabled, those files may be copied to this Google Drive vault and other devices that enable it. Turn it off before connecting if you have not reviewed or do not trust those files. Tether credentials, workspace layouts and backups stay local. Confirming the folder applies this choice.', attr: { id: 'tether-picker-plugin-data-warning' } });
		const navPath = this.pathStack.map(f => f.name).join(' / ');
		contentEl.createEl('div', { text: 'My Drive' + (navPath ? ' / ' + navPath : ''), cls: 'gdrive-folder-path' });
		const actions = contentEl.createDiv({ cls: 'tether-picker-actions' });
		if (this.pathStack.length > 0) {
			actions.createEl('button', { text: 'Back' }).onClickEvent(async () => {
				if (this.selecting) return;
				this.pathStack.pop();
				const prev = this.pathStack[this.pathStack.length - 1];
				this.currentFolderId = prev?.id || 'root';
				this.currentFolderName = prev?.name || 'My Drive';
				await this.render();
			});
		}
		const select = actions.createEl('button', { text: this.mode === 'existing' ? 'Use this vault' : 'Create vault here', cls: 'mod-cta' });
		select.disabled = this.mode === 'existing' && this.currentFolderId === 'root';
		select.onClickEvent(async () => {
			if (this.selecting || select.disabled) return;
			this.selecting = true; select.disabled = true; toggle.disabled = true; select.setText('Connecting…');
			try {
				await this.onSelect({ id: this.currentFolderId, name: this.currentFolderName, mimeType: '', modifiedTime: '' }, this.otherPluginData);
				this.close();
			} catch (error) {
				new Notice(error instanceof Error ? error.message : String(error), 7000);
				select.disabled = false; toggle.disabled = false;
				select.setText(this.mode === 'existing' ? 'Use this vault' : 'Create vault here');
			} finally { this.selecting = false; }
		});
		const searchBar = contentEl.createDiv({ cls: 'tether-folder-search-bar' });
		const search = searchBar.createEl('input', { cls: 'tether-folder-search', attr: {
			type: 'search', placeholder: 'Search folders in this location…', 'aria-label': 'Search folders in this location'
		} });
		const count = searchBar.createEl('small', { cls: 'tether-folder-search-count', attr: { 'aria-live': 'polite' } });
		const rows: { name: string; element: HTMLElement }[] = [];
		const filter = () => {
			const query = search.value.trim().toLocaleLowerCase();
			let matches = 0;
			for (const row of rows) {
				row.element.hidden = !row.name.includes(query);
				if (!row.element.hidden) matches++;
			}
			count.setText(query ? (matches ? `${matches} matching ${matches === 1 ? 'folder' : 'folders'}` : 'No matching folders in this location') : '');
		};
		search.addEventListener('input', filter);
		const listEl = contentEl.createDiv({ cls: 'gdrive-folder-list' });
		listEl.createEl('p', { text: 'Loading folders…' });
		const folderId = this.currentFolderId;
		try {
			const folders = await this.client.listFolders(folderId);
			if (folderId !== this.currentFolderId || !listEl.isConnected) return;
			listEl.empty();
			if (this.mode === 'new') new Setting(listEl)
				.setName('New folder').addButton(b => b.setButtonText('Create').onClick(() => {
					new CreateFolderModal(this.app, this.client, folderId, () => { void this.render(); }).open();
				}));
			if (!folders.length) listEl.createEl('p', { text: 'No subfolders in this folder.' });
			for (const folder of [...folders].sort((a,b) => Number(!!b.properties?.tetherSync) - Number(!!a.properties?.tetherSync) || a.name.localeCompare(b.name))) {
				const row = new Setting(listEl).setName(folder.name);
				rows.push({ name: folder.name.toLocaleLowerCase(), element: row.settingEl });
				if (folder.properties?.tetherSync) row.setDesc(folder.properties.tetherSync === '3' ? 'Encrypted Tether vault' : 'Tether vault');
				row.addButton(b => b.setButtonText('Open').onClick(async () => {
					if (this.selecting) return;
					this.pathStack.push({ id: folder.id, name: folder.name });
					this.currentFolderId = folder.id; this.currentFolderName = folder.name; await this.render();
				}));
			}
			filter();
		} catch (error) {
			if (folderId !== this.currentFolderId || !listEl.isConnected) return;
			listEl.empty(); this.renderFolderFetchError(listEl, error);
		}
	}

	private renderFolderFetchError(parent: HTMLElement, error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		parent.createEl('p', { text: 'Tether could not load your Google Drive folders.' });
		parent.createEl('p', { text: message, cls: 'gdrive-folder-error-message' });

		const steps = this.getFolderFetchSteps(error);
		const list = parent.createEl('ol', { cls: 'gdrive-folder-error-steps' });
		steps.forEach(step => list.createEl('li', { text: step }));

		new Setting(parent)
			.setName('Try again')
			.setDesc('If you changed OAuth settings or permissions, sign in to Tether again before retrying.')
			.addButton(btn => btn
				.setButtonText('Retry')
				.setCta()
				.onClick(() => this.render()));
	}

	private getFolderFetchSteps(error: unknown): string[] {
		if (error instanceof GoogleDriveApiError && error.status === 403) {
			const steps = [
				'In Google Cloud, confirm the Google Drive API is enabled for the same project that owns this OAuth client.',
				'For Personal mode, sign in with the Google account that created the app and grant the requested Drive permissions.',
				'For an External app, check the requested Drive scopes under Data Access. If it is still in Testing, confirm your account is listed under Audience > Test users.'
			];

			if (error.hint) {
				return [error.hint, ...steps];
			}

			return steps;
		}

		return [
			'Check your internet connection and try again.',
			'Confirm the Google Drive API is enabled in Google Cloud.',
			'Log out of Tether and log in again if you recently changed OAuth settings.'
		];
	}

	onClose() {
		const { contentEl } = this;
		contentEl.empty();
	}
}

class CreateFolderModal extends Modal {
	client: GoogleDriveClient;
	parentId: string;
	onCreated: (folder: DriveFile) => void;
	folderName: string = '';

	constructor(app: App, client: GoogleDriveClient, parentId: string, onCreated: (folder: DriveFile) => void) {
		super(app);
		this.client = client;
		this.parentId = parentId;
		this.onCreated = onCreated;
	}

	onOpen() {
		const { contentEl } = this;
		contentEl.createEl('h2', { text: 'Create New Sub-Folder' });

		new Setting(contentEl)
			.setName('Folder Name')
			.addText(text => text
				.setPlaceholder('Enter folder name...')
				.onChange(value => this.folderName = value));

		new Setting(contentEl)
			.addButton(btn => btn
				.setButtonText('Create')
				.setCta()
				.onClick(async () => {
					if (!this.folderName) {
						new Notice('Please enter a folder name');
						return;
					}
					try {
						const folder = await this.client.createFolder(this.folderName, this.parentId);
						new Notice(`Folder "${this.folderName}" created`);
						this.onCreated(folder);
						this.close();
					} catch (error) {
						new Notice('Failed to create folder: ' + error.message);
					}
				}));
	}

	onClose() {
		const { contentEl } = this;
		contentEl.empty();
	}
}
