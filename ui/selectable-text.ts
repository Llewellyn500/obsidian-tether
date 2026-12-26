import { App, Modal } from 'obsidian';

export function showSelectableText(app: App, title: string, hint: string, value: string, rows: number) {
	const modal = new Modal(app);
	modal.titleEl.setText(title);
	modal.contentEl.createEl('p', { text: hint });
	const field = modal.contentEl.createEl('textarea', {
		cls: 'tether-selectable-text', attr: { 'aria-label': title }
	});
	field.readOnly = true;
	field.rows = rows;
	field.value = value;
	modal.onClose = () => { field.value = ''; };
	modal.open();
	field.focus();
	field.select();
}
