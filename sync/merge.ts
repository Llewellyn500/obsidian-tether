// Anchor changes to lines that occur exactly once in both versions. Repeated
// passages stay in one hunk so an ambiguous alignment cannot drop an edit.
interface Edit { start: number; end: number; text: string }

// A repeated final task is still ambiguous when it has no trailing newline.
const lineKey = (line: string) => line.replace(/\r?\n$/, '');

function unique(lines: string[]) {
	const index = new Map<string, number>();
	lines.forEach((line, i) => {
		const key = lineKey(line);
		index.set(key, index.has(key) ? -1 : i);
	});
	return index;
}

function edits(base: string[], next: string[]): Edit[] {
	const before = unique(base);
	const after = unique(next);
	let left = 0;
	let right = 0;
	const result: Edit[] = [];
	function gap(i: number, j: number) {
		let end = i;
		let limit = j;
		// Between unique anchors, a length change can match either copy of
		// a repeated line. Keep that entire gap together for overlap checks.
		if (end - left === limit - right) {
			while (left < end && base[left] === next[right]) { left++; right++; }
			while (left < end && base[end - 1] === next[limit - 1]) { end--; limit--; }
		}
		if (left < end || right < limit) result.push({ start: left, end, text: next.slice(right, limit).join('') });
		left = i + 1;
		right = j + 1;
	}
	for (let i = 0; i < base.length; i++) {
		const key = lineKey(base[i]);
		const j = after.get(key);
		if (before.get(key) === i && j !== undefined && j >= right && base[i] === next[j]) gap(i, j);
	}
	gap(base.length, next.length);
	return result;
}

function lines(text: string) {
	return text.match(/[^\n]*\n|[^\n]+$/g) || [];
}

export function mergeMarkdown(base: string, local: string, remote: string): string | null {
	if (local === remote || remote === base) return local;
	if (local === base) return remote;
	if ([base, local, remote].some(text => text.includes('\0'))) return null;
	const original = lines(base);
	const changes = [...edits(original, lines(local)), ...edits(original, lines(remote))];
	changes.sort((a, b) => a.start - b.start || a.end - b.end);
	const output: string[] = [];
	let previous: Edit | undefined;
	let cursor = 0;
	for (const change of changes) {
		if (previous && change.start === previous.start && change.end === previous.end && change.text === previous.text) continue;
		if (change.start < cursor || change.start === previous?.start) return null;
		output.push(original.slice(cursor, change.start).join(''), change.text);
		cursor = change.end;
		previous = change;
	}
	return output.join('') + original.slice(cursor).join('');
}
