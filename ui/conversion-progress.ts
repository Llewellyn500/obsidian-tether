import type { ConversionProgress } from '../sync/conversion';

export function renderConversionProgress(container: HTMLElement, state?: ConversionProgress, pausing = false) {
	container.empty();
	const status = container.createDiv({ cls: 'tether-convert-summary' });
	const label = pausing ? 'Pausing safely…' : state?.phase === 'verify' ? 'Verifying Drive files…' : state?.phase === 'convert'
		? (state.done + ' of ' + state.total + ' files converted') : 'Checking Drive files…';
	status.createEl('span', { text: label });
	const percent = state?.total ? Math.round(100 * state.done / state.total) : undefined;
	if (percent !== undefined) status.createEl('strong', { text: percent + '%' });
	const bar = container.createEl('progress', { cls: 'tether-progress', attr: { max: '100', 'aria-label': 'Conversion progress' } });
	if (percent !== undefined) bar.value = percent;
	if (state?.active.length) {
		container.createEl('p', { cls: 'tether-muted tether-convert-count', text: state.active.length + (state.active.length === 1 ? ' file converting' : ' files converting') + ' · Up to ' + state.workers + ' at once' });
		for (const item of state.active) {
			const row = container.createDiv({ cls: 'tether-convert-file' });
			const heading = row.createDiv({ cls: 'tether-convert-summary' });
			heading.createEl('span', { text: item.name, attr: { title: item.name } });
			const pct = item.total ? Math.min(100, Math.round(100 * (item.transferred || 0) / item.total)) : undefined;
			heading.createEl('span', { text: pct === undefined ? 'Preparing' : pct === 100 ? 'Verifying' : pct + '%', cls: 'tether-muted' });
			const fileBar = row.createEl('progress', { cls: 'tether-progress', attr: { max: '100', 'aria-label': 'File conversion progress' } });
			if (pct !== undefined) fileBar.value = pct;
		}
	}
}
