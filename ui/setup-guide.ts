import { App, Modal, Notice } from 'obsidian';
import { PERSONAL_MODE_SETUP_URL, TETHER_REDIRECT_URI, DRIVE_API_SETUP_URL } from '../auth/setup';

export class SetupGuideModal extends Modal {
	constructor(app: App) {
		super(app);
	}

	onOpen() {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass('gdrive-setup-modal');

		contentEl.createEl('h2', { text: 'Set up Tether with Google' });
		const guide = contentEl.createDiv({ cls: 'setup-steps-scroll' });
		guide.setAttr('style', 'max-height: 70vh; overflow-y: auto; padding-right: 10px; margin-bottom: 20px;');

		guide.createEl('p', {
			text: 'First time only: create your personal OAuth client. Google Personal mode works with the account that created it, without the unverified-app warning or seven-day Testing token limit. Reuse these credentials on your own devices.'
		});

		const steps = guide.createEl('ol');
		const createProject = steps.createEl('li');
		createProject.createEl('a', {
			text: 'Open Google Personal mode setup',
			href: PERSONAL_MODE_SETUP_URL,
			cls: 'external-link'
		});
		createProject.appendText(' with the Google account you use for Drive. Create or select a Personal mode project.');

		const createClient = steps.createEl('li', {
			text: 'Choose Web application and add this value under Authorized redirect URIs.'
		});
		const redirect = createClient.createEl('code', { text: TETHER_REDIRECT_URI });
		redirect.setAttr('style', 'display: block; margin: 8px 0; padding: 8px; overflow-wrap: anywhere; user-select: all;');

		createClient.createEl('button', { text: 'Copy redirect URI' }).onClickEvent(async () => {
			try {
				await navigator.clipboard.writeText(TETHER_REDIRECT_URI);
				new Notice('Redirect URI copied.');
			} catch { new Notice('Select and copy the redirect URI above.'); }
		});
		steps.createEl('li', { text: 'Create the client and select Download JSON before closing the dialog. Keep that file private.' });
		const enable = steps.createEl('li');
		enable.createEl('a', { text: 'Enable Google Drive API', href: DRIVE_API_SETUP_URL, cls: 'external-link' });
		enable.appendText(' in the SAME Google Cloud project.');
		const remainingSteps = [
			'Back in Tether, select Import JSON and choose the file you downloaded. Alternatively enter the Client ID and Client Secret yourself.',
			'Select Sign in with Google and grant Drive access using the same Google account.',
			'Select Open in Obsidian on the callback page. If your browser cannot open Obsidian, copy the full response URL and paste it into the Authorization URL field.',
			'Choose Create vault to create a new Drive folder, or Choose vault to use an existing Drive vault. The local vault name can differ.'
		];
		remainingSteps.forEach(text => steps.createEl('li', { text }));
		guide.createEl('p', { text: 'On another device, reuse the credentials using Copy credentials and Paste credentials; sign in separately. Never transfer your complete plugin data file or Google sign-in tokens.' });

		guide.createEl('h3', { text: 'If you already have an External project' });
		guide.createEl('p', {
			text: 'You can keep using your current project and billing setup. To remove the warning on that project, submit the Drive permissions in Google Auth Platform → Verification Center.'
		});
		guide.createEl('p', {
			text: 'Google sets Personal mode when you create a project. If you prefer this route, create a separate Personal mode project alongside your External project. In Tether, select Log Out if you are signed in, then select Edit Keys and replace your credentials. Sign in with the account that created the Personal mode app. Repeat on every device or vault using the old credentials.'
		});

		const buttons = contentEl.createDiv({ cls: 'modal-button-container' });
		buttons.createEl('button', { text: 'Done', cls: 'mod-cta' }).onClickEvent(() => this.close());
	}

	onClose() {
		this.contentEl.empty();
	}
}
