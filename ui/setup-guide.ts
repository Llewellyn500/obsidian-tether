import { App, Modal } from 'obsidian';

const PERSONAL_MODE_SETUP_URL = 'https://console.cloud.google.com/auth/overview/personal';
const TETHER_REDIRECT_URI = 'https://llewellyn500.github.io/obsidian-tether/oauth/callback.html';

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
			text: 'Use Personal mode to sync with your own Google account. Google skips app verification, the unverified-app warning, and the seven-day Testing token limit for this setup.'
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

		const remainingSteps = [
			'Create the client. Save the Client ID and Client Secret before closing the dialog.',
			'In the same project, open APIs & Services → Library, search for Google Drive API, and select Enable.',
			'Paste your credentials into Tether settings and select Continue.',
			'Select Open Login Page, sign in with the same Google account, and grant the requested Drive permissions.',
			'Copy the full URL from the callback page, paste it into Authorization URL, and select Verify Login.',
			'Choose Create vault to create a new Drive folder, or Choose vault to use an existing Drive vault. The local vault name can differ.'
		];
		remainingSteps.forEach(text => steps.createEl('li', { text }));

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
