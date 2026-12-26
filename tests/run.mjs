import { build } from 'esbuild';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const testDir = dirname(fileURLToPath(import.meta.url));
const outputDir = await mkdtemp(join(tmpdir(), 'tether-tests-'));
const outfile = join(outputDir, 'sync-engine.test.cjs');

const obsidianStub = {
	name: 'obsidian-stub',
	setup(builder) {
		builder.onResolve({ filter: /^obsidian$/ }, () => ({
			path: 'obsidian',
			namespace: 'obsidian-stub'
		}));
		builder.onLoad({ filter: /.*/, namespace: 'obsidian-stub' }, () => ({
			loader: 'ts',
			contents: `
				export class Notice { constructor(_message?: string) {} }
				export class Plugin {}
				export class PluginSettingTab {}
				export const addIcon = () => {};

				export const Platform = {
					isDesktop: true,
					isMobile: false,
					isDesktopApp: true,
					isMobileApp: false,
					isIosApp: false,
					isAndroidApp: false,
					isPhone: false,
					isTablet: false
				};
				export class ItemView {
					containerEl: any = {};
					constructor(_leaf?: any) {}
				}
				export class TFile {}
				export class Modal {
					contentEl: any;
					app: any;
					constructor(app: any) { this.app = app; }
					close() {}
				}
				export class Setting {
					row: any;
					settingEl: any;
					constructor(parent: any) { this.row = parent.createDiv(); this.settingEl = this.row; }
					setName(text: string) { this.row.createEl('span', {text}); return this; }
					setDesc(text: string) { this.row.createEl('span', {text}); return this; }
					addButton(fn: any) {
						const el = this.row.createEl('button');
						const button = {
							setButtonText: (text: string) => { el.setText(text); return button; },
							setCta: () => button,
							onClick: (callback: any) => { el.onClickEvent(callback); return button; }
						};
						fn(button); return this;
					}
				}
				export class MarkdownView {}
				export const normalizePath = (path: string) => path.replace(/\\\\/g, '/');
				export const requestUrl = async () => { throw new Error('Unexpected live request in test.'); };
			`
		}));
	}
};

try {
	await build({
		entryPoints: [join(testDir, 'sync-engine.test.ts')],
		bundle: true,
		platform: 'node',
		format: 'cjs',
		target: 'node20',
		outfile,
		plugins: [obsidianStub],
		logLevel: 'silent'
	});

	const exitCode = await new Promise((resolve, reject) => {
		const child = spawn(process.execPath, ['--test', outfile], { stdio: 'inherit' });
		child.on('error', reject);
		child.on('exit', code => resolve(code ?? 1));
	});
	process.exitCode = exitCode;
} finally {
	await rm(outputDir, { recursive: true, force: true });
}
