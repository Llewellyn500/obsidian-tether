import { Setting } from 'obsidian';

interface VaultSettingsState {
 selected: boolean;
 linked: boolean;
 name?: string;
 syncing: boolean;
 failed?: boolean;
 driveId?: string;
}

export function renderVaultSettings(
 section: HTMLElement,
 state: VaultSettingsState,
 choose: (mode: 'new' | 'existing') => unknown,
 openDrive: (id: string) => unknown,
) {
 section.empty();
 section.createEl('h3', { text: 'Your vault' });
 if (state.selected && state.syncing) {
  const row = new Setting(section)
   .setName(state.name || 'Syncing your vault')
   .setDesc('Sync in progress. Open the Tether sidebar to see the progress.');
  if (state.linked && state.driveId) row.addButton(button => button.setButtonText('Open in Drive').onClick(() => { openDrive(state.driveId!); }));
 } else if (state.linked && state.driveId) {
  new Setting(section).setName(state.name || 'Connected vault')
   .setDesc(state.failed ? 'The last sync needs attention. Open the Tether sidebar for details.' : 'Connected to Google Drive. This device can have a different vault name.')
   .addButton(button => button.setButtonText('Open in Drive').onClick(() => { openDrive(state.driveId!); }));
  section.createEl('p', { text: 'To link a different Drive vault, open a new empty Obsidian vault and set up Tether there.', cls: 'tether-muted tether-vault-note' });
 } else {
  if (state.selected && state.failed) {
   new Setting(section).setName('Vault sync needs attention').setDesc('Open the Tether sidebar for details, or use Sync now below to retry.');
  }
  new Setting(section).setName('Start a new vault')
   .setDesc("Create a new folder in Google Drive using this vault's name.")
   .addButton(button => button.setButtonText('Create vault').onClick(() => { choose('new'); }));
  new Setting(section).setName('Use an existing vault')
   .setDesc('Choose a vault folder in Drive and download it into this device. Its local name can be different.')
   .addButton(button => button.setButtonText('Choose vault').setCta().onClick(() => { choose('existing'); }));
 }
}
