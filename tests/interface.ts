
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SyncStatusView, ConflictView, statusBarLabel } from '../ui/sync-view';
import { changedSections, proposedMerge, reviewMerge } from '../ui/conflict-view';
import { ConflictFileView, openConflictFile, VIEW_TYPE_CONFLICT_FILE } from '../ui/conflict-file-view';
import { TFile } from 'obsidian';
import TetherPlugin from '../main';
import { FolderSuggestModal } from '../ui/folder-modal';
import { renderOtherPluginDataConsent } from '../ui/plugin-data-consent';
import { renderVaultSettings } from '../ui/vault-settings';
import { renderConversionProgress } from '../ui/conversion-progress';
import { VersionHistoryModal, historyDiff } from '../ui/history-modal';
import { addPassphraseVisibility } from '../ui/encryption-modal';

class ElementStub {
 children: ElementStub[] = [];
 text = '';
 cls = '';
 disabled = false;
 checked = false;
 isConnected = true;
 value: any = '';
 hidden = false;
 private listeners = new Map<string, () => void>();
 open = false;
 focus() {}
 callback?: () => any;
 constructor(public tag = 'div', options: any = {}) { this.text = options.text || ''; this.cls = options.cls || ''; }
 createEl(tag: string, options: any = {}) { const el = new ElementStub(tag, options); this.children.push(el); return el; }
 createDiv(options: any = {}) { return this.createEl('div', options); }
 empty() { this.children = []; }
 addClass(name: string) { this.cls += ' ' + name; }
 setText(text: string) { this.text = text; }
 setAttribute(_name: string, _value: string) {}
 onClickEvent(callback: () => any) { this.callback = callback; }
 addEventListener(event: string, fn: () => void) { this.listeners.set(event, fn); }
 fire(event: string) { this.listeners.get(event)?.(); }
 querySelector(selector: string): ElementStub | undefined { return this.walk().find(el => el.cls.split(' ').includes(selector.slice(1))); }
 walk(): ElementStub[] { return [this, ...this.children.flatMap(c => c.walk())]; }
 get allText(): string { return this.walk().map(e => e.text).join(' '); }
 button(label: string) { const button = this.walk().find(e => e.tag === 'button' && e.text === label); assert.ok(button, 'Missing button ' + label); return button; }
}
const stats = {totalFiles: 0, processed: 0, failed: 0, currentFile: '', detail: '', status: 'Synced', lastSync: 'Today', errors: [], conflicts: [], deferred: []};
function view<T>(ui: T, plugin: any) {
 const main = new ElementStub();
 (ui as any).containerEl = { children: [new ElementStub(), main] };
 (ui as any).app = { plugins: { getPlugin: () => plugin }, vault: { adapter: {
  stat: async () => ({size: 32}), read: async (path: string) => path.includes('recovery') ? 'Drive version' : 'Local version'
 } } };
 return main;
}

test('sync dashboard has one sync action and opens separate conflicts workspace', async () => {
 let manual = 0, reviews = 0;
 const plugin = { settings: {folderId: 'parent', accessToken: 'fake', folderName: 'Test', syncInterval: 1}, stateManager: { pending: new Map(), get: () => ({remoteName: 'Shared Vault'}) }, syncEngine: { stats }, manualSync: () => {manual++;}, activateConflictView: () => {reviews++;} };
 const ui = new SyncStatusView({} as any);
 const main = view(ui, plugin);
 await ui.onOpen();
 assert.match(main.allText, /Up to date/);
 assert.match(main.allText, /Shared Vault/);
 assert.doesNotMatch(main.allText, /Stop Auto Sync|\bPull\b|\bPush\b/);
 await main.button('Sync now').callback!();
 await main.button('Conflicts').callback!();
 assert.equal(manual, 1); assert.equal(reviews, 1);
});

test('conflict workspace displays both copies and connects keep/merge actions to the real sync interface', async () => {
 const conflict = { originalPath: 'Note.md', path: 'Note (Tether recovery abc).md', timestamp: '', revision: 'r2', hash: 'abc' };
 const calls: any[] = [];
 const plugin = { isSyncing: false, settings: {}, syncEngine: { stats: {...stats, status: 'Conflict', conflicts: [conflict]} }, stateManager: { get: () => undefined }, applyConflictReview: async (review: any, choice: string, draft: string, applying: () => void) => { calls.push([review.conflict, choice, draft]); applying(); calls.push('sync'); return 'Conflict resolved.'; } };
 const ui = new ConflictView({} as any);
 const main = view(ui, plugin);
 await ui.onOpen();
 await new Promise(resolve => setTimeout(resolve, 0));
 assert.match(main.allText, /This device/);
 assert.match(main.allText, /Google Drive/);
 assert.match(main.allText, /Local version/);
 assert.match(main.allText, /Drive version/);
 const textareas = main.walk().filter(el => el.tag === 'textarea');
 assert.deepEqual(textareas.map(el => el.value), ['Local version\nDrive version']);
 await main.button('Keep Drive copy').callback!();
 assert.deepEqual(calls[0], [conflict, 'remote', undefined]);
 assert.equal(calls[1], 'sync');
 main.button('Merge').callback!();
 textareas[0].value = 'Combined';
 await main.button('Save merged note').callback!();
 assert.deepEqual(calls[2], [conflict, 'merged', 'Combined']);
});

test('conflicts open during a pull, update live, and keep the selected editor and draft intact', async () => {
 const first = { originalPath: 'Welcome.md', path: 'recovery.md', timestamp: '', revision: 'v1', hash: 'a' };
 const second = { ...first, originalPath: 'Folder/Other.md', revision: 'v2' };
 const plugin = { isSyncing: true, syncEngine: { stats: {...stats, status: 'Syncing', conflicts: [first]} } };
 const ui = new ConflictView({} as any);
 const main = view(ui, plugin);
 const opening = ui.onOpen();
 assert.match(main.allText, /Welcome.md/);
 assert.match(main.allText, /This device/);
 assert.equal(main.button('Keep Drive copy').disabled, false);
 await opening;
 await new Promise(resolve => setTimeout(resolve, 0));
 main.button('Merge').callback!();
 const editor = main.walk().find(el => el.tag === 'textarea')!;
 editor.value = 'Draft in progress';
 editor.fire('input');
 ui.updateStats({status:'Syncing', conflicts: [first, second]});
 assert.equal(main.walk().find(el => el.tag === 'textarea'), editor);
 assert.match(main.allText, /1 of 2/);
 const select = main.walk().find(el => el.tag === 'select')!;
 select.value = second.originalPath;
 select.fire('change');
 assert.match(main.allText, /2 of 2/);
 const again = main.walk().find(el => el.tag === 'select')!;
 again.value = first.originalPath;
 again.fire('change');
 await new Promise(resolve => setTimeout(resolve, 0));
 assert.equal(main.walk().find(el => el.tag === 'textarea')?.value, 'Draft in progress');
 plugin.isSyncing = false;
 ui.updateStats({status:'Conflict', conflicts: [first, second]});
 assert.equal(main.button('Save merged note').disabled, false);
 ui.updateStats({status:'Pending',conflicts:[second],deferred:[{path:first.originalPath,reason:'Close the note before merging.'}]});
 assert.match(main.allText,/Close the note before merging/);
 assert.equal(main.walk().find(el => el.tag === 'textarea')?.value, 'Draft in progress');
 ui.updateStats({status:'Conflict', conflicts: [second]});
 assert.match(main.allText, /Other.md/);
 assert.doesNotMatch(main.allText, /Welcome.md/);
 ui.updateStats({status:'Synced', conflicts: []});
 assert.match(main.allText, /No conflicts to review/);
});

test('opening the review tab before the first conflict shows progress, then the changed lines', async () => {
 const plugin = { isSyncing: true, syncEngine: { stats: {...stats, status: 'Syncing'} } };
 const ui = new ConflictView({} as any);
 const main = view(ui, plugin);
 (ui as any).app.vault.adapter.read = async (path: string) => 'Heading\n' + path + '\nCommon ending';
 await ui.onOpen();
 assert.match(main.allText, /Checking for conflicts/);
 ui.updateStats({ status: 'Syncing', conflicts: [{originalPath:'Note.md',path:'recovery.md',timestamp:'',revision:'v1',hash:'a'}] });
 await new Promise(resolve => setTimeout(resolve, 0));
 assert.doesNotMatch(main.allText, /Common ending/);
 assert.match(main.allText, /recovery.md/);
 main.button('Full notes').callback!();
 assert.match(main.allText, /Common ending/);
});

test('initial restore counts discovered items without a false percentage or zero active files row', async () => {
 const plugin = {isSyncing:true, settings:{folderId:'parent',accessToken:'test'}, syncEngine:{stats:{...stats, status:'Syncing', workerLimit:2, discovery:{folders:1,items:5}, totalFiles:2, processed:2}}};
 const ui = new SyncStatusView({} as any);
 const main = view(ui,plugin);
 await ui.onOpen();
 assert.match(main.allText,/5 items found/);
 assert.doesNotMatch(main.allText,/100%|0 files syncing/);
});

test('existing vault picker selects exact folder and does not offer to create another', async () => {
 const chosen: string[] = [];
 const client = { listFolders: async (id: string) => id === 'root' ? [{id: 'abc', name: 'Shared', properties: {tetherSync: '2'}}] : [] };
 const picker = new FolderSuggestModal({} as any, client as any, f => { chosen.push(f.id); }, 'existing');
 const main = new ElementStub();
 (picker as any).contentEl = main;
 await picker.onOpen();
 assert.equal(main.button('Use this vault').disabled,true);
 assert.doesNotMatch(main.allText,/Create vault here/);
 await main.button('Open').callback!();
 assert.equal(main.button('Use this vault').disabled,false);
 await main.button('Use this vault').callback!();
 assert.deepEqual(chosen,['abc']);
});

test('folder search filters immediately without more Drive requests and can be cleared', async () => {
 let requests = 0;
 const client = { listFolders: async () => { requests++; return [{id:'a',name:'04_Documents'},{id:'b',name:'Testing Folder'},{id:'c',name:'Test Archive'}]; } };
 const picker = new FolderSuggestModal({} as any,client as any,()=>{},'new');
 const main=new ElementStub();
 (picker as any).contentEl=main;
 await picker.onOpen();
 const input=main.querySelector('.tether-folder-search')!;
 const list=main.querySelector('.gdrive-folder-list')!;
 input.value='  TEST '; input.fire('input');
 assert.equal(list.children.find(el=>el.allText.includes('04_Documents'))!.hidden,true);
 assert.equal(list.children.find(el=>el.allText.includes('Testing Folder'))!.hidden,false);
 assert.match(main.allText,/2 matching folders/);
 input.value='unmatched';input.fire('input');
 assert.match(main.allText,/No matching folders/);
 input.value='';input.fire('input');
 assert.equal(list.children.filter(el=>el.hidden).length,0);
 assert.equal(requests,1);
});

test('sync dashboard separates overall progress, current file transfer and connection details', async () => {
 const path='Notes/Work Board.md';
 const plugin={isSyncing:true,settings:{folderId:'parent',accessToken:'fake',syncInterval:1},stateManager:{pending:new Map(),get:()=>({remoteName:'Testing'})},syncEngine:{stats:{...stats,status:'Syncing',processed:12,totalFiles:824,currentFile:path,detail:'Uploading Work Board.md: 2.8 KB',transfer:{direction:'upload',path,transferred:1024,total:2867}}}};
 const ui=new SyncStatusView({} as any);
 const main=view(ui,plugin);
 await ui.onOpen();
 assert.match(main.querySelector('.tether-connection-card')!.allText.replace(/\s+/g,' '),/Drive vault Testing Last synced Today/);
 assert.match(main.querySelector('.tether-progress-card')!.allText.replace(/\s+/g,' '),/Vault progress 1% 12 \/ 824/);
 assert.match(main.querySelector('.tether-current-card')!.allText.replace(/\s+/g,' '),/Uploading Work Board.md 1.0 KB \/ 2.8 KB 36%/);
 assert.equal(main.walk().filter(el=>el.text==='Work Board.md').length,1);
});


test('vault settings show actual sync progress and update to linked or retry states', () => {
 const section = new ElementStub();
 const opened: string[] = [];
 const chosen: string[] = [];
 const render = (state: any) => renderVaultSettings(section as any, state, mode => chosen.push(mode), id => opened.push(id));
 render({selected:true,linked:false,name:'Testing',syncing:true});
 assert.match(section.allText,/Testing Sync in progress/);
 assert.doesNotMatch(section.allText,/Connecting your vault|Choose vault|Create vault/);
 render({selected:true,linked:true,name:'Testing',syncing:true,driveId:'abc'});
 assert.match(section.allText,/Sync in progress/);
 render({selected:true,linked:true,name:'Testing',syncing:false,driveId:'abc'});
 assert.match(section.allText,/Connected to Google Drive/);
 assert.doesNotMatch(section.allText,/Sync in progress/);
 section.button('Open in Drive').callback!();
 assert.deepEqual(opened,['abc']);
 render({selected:true,linked:false,syncing:false,failed:true});
 assert.match(section.allText,/Vault sync needs attention/);
 section.button('Choose vault').callback!();
 assert.deepEqual(chosen,['existing']);
});


test('dashboard shows separate progress rows for concurrently transferring files', async () => {
 const activeFiles=[{path:'A.md',transfer:{direction:'upload',path:'A.md',transferred:50,total:100}},{path:'B.pdf',transfer:{direction:'download',path:'B.pdf',transferred:25,total:100}}];
 const plugin={isSyncing:true,settings:{folderId:'parent',accessToken:'fake',syncInterval:1},stateManager:{pending:new Map(),get:()=>({remoteName:'Testing'})},syncEngine:{stats:{...stats,status:'Syncing',processed:2,totalFiles:10,activeFiles}}};
 const ui=new SyncStatusView({} as any);
 const main=view(ui,plugin);
 await ui.onOpen();
 assert.match(main.allText,/2 files syncing/);
 assert.match(main.allText.replace(/\s+/g,' '),/Uploading A.md 50 B \/ 100 B 50%/);
 assert.match(main.allText.replace(/\s+/g,' '),/Downloading B.pdf 25 B \/ 100 B 25%/);
});


test('dashboard explains single-worker limits and has no blinking dot', async () => {
 const plugin={isSyncing:true,settings:{folderId:'parent',accessToken:'fake',syncInterval:1},stateManager:{pending:new Map(),get:()=>({remoteName:'Testing'})},syncEngine:{stats:{...stats,status:'Syncing',processed:1,totalFiles:10,workerLimit:1,workerLimitReason:'Google Drive is limiting requests',activeFiles:[{path:'A.md',transfer:{direction:'upload',path:'A.md',transferred:50,total:100}}]}}};
 const ui=new SyncStatusView({} as any);
 const main=view(ui,plugin);
 await ui.onOpen();
 assert.match(main.allText,/1 file syncing/);
 assert.match(main.allText,/Up to 1 at once/);
 assert.match(main.allText,/Google Drive is limiting requests/);
 assert.equal(main.querySelector('.tether-status-dot'),undefined);
});


test('routine cloud checks leave the dashboard intact; real transfers and failures are visible', async () => {
 const plugin={isSyncing:false,settings:{folderId:'parent',accessToken:'fake',syncInterval:1},stateManager:{pending:new Map(),get:()=>({remoteName:'Testing'})},syncEngine:{stats}};
 const ui=new SyncStatusView({} as any);
 const main=view(ui,plugin);
 await ui.onOpen();
 const header=main.querySelector('.tether-dashboard-heading');
 const details=main.querySelector('.tether-details')!;
 details.open=true;
 plugin.isSyncing=true;
 const checking={...stats,status:'Syncing',backgroundCheck:true,totalFiles:1};
 ui.updateStats(checking);
 assert.equal(statusBarLabel(checking,0),'Synced');
 assert.match(main.allText,/Up to date/);
 assert.equal(main.querySelector('.tether-dashboard-heading'),header);
 assert.equal(main.querySelector('.tether-details'),details);
 assert.equal(details.open,true);
 assert.equal(main.querySelector('.tether-progress-card'),undefined);
 assert.equal(main.button('Sync now').disabled,false);
 plugin.isSyncing=false;
 ui.updateStats(stats);
 assert.equal(main.querySelector('.tether-dashboard-heading'),header);
 assert.equal(main.button('Sync now').disabled,false);
 plugin.isSyncing=true;
 const transfer={direction:'download' as const,path:'new.pdf',transferred:20,total:100};
 const transferring={...checking,transfer,activeFiles:[{path:'new.pdf',transfer}]};
 ui.updateStats(transferring);
 assert.equal(statusBarLabel(transferring,0),'Syncing');
 assert.match(main.allText,/Downloading new.pdf/);
 assert.ok(main.querySelector('.tether-progress-card'));
 plugin.isSyncing=false;
 ui.updateStats({...stats,status:'Failed',failed:1,errors:[{path:'new.pdf',message:'Network failed'}]});
 assert.match(main.allText,/Sync needs attention/);
 assert.match(main.allText,/Network failed/);
});

test('queued live edits use a stable heading and do not open diagnostics by themselves', async () => {
 const plugin={isSyncing:false,settings:{folderId:'parent',accessToken:'fake',syncInterval:1},stateManager:{pending:new Map([['Note.md',{}]]),get:()=>({remoteName:'Testing'})},syncEngine:{stats:{...stats,status:'Pending'}}};
 const ui=new SyncStatusView({} as any);
 const main=view(ui,plugin);
 await ui.onOpen();
 assert.match(main.allText,/Syncing changes/);
 assert.equal(main.querySelector('.tether-details')!.open,false);
 assert.equal(statusBarLabel(plugin.syncEngine.stats,1),'Changes to sync');
 plugin.isSyncing=true;
 ui.updateStats({...stats,status:'Syncing',totalFiles:1});
 assert.match(main.allText,/Syncing changes/);
 assert.equal(statusBarLabel({...stats,status:'Syncing'},1),'Changes to sync');
 assert.equal(main.querySelector('.tether-details')!.open,false);
 plugin.isSyncing=false;
 ui.updateStats({...stats,status:'Offline'});
 assert.match(main.allText,/Offline/);
});


test('separate conflicting edits are numbered, with unchanged text between them omitted', () => {
 const sections = changedSections('Heading\nDevice link\nCommon paragraph\nEnding','Heading\nDrive link\nCommon paragraph\nEnding\nAttachment link\nNew text');
 assert.deepEqual(sections,[{from:[2,2],lines:[['Device link'],['Drive link']]},{from:[5,5],lines:[[],['Attachment link','New text']]}]);
 assert.deepEqual(changedSections('same','same'),[]);
 assert.deepEqual(changedSections('a\nb','a\n\nb'),[{from:[2,2],lines:[[],['']]}]);
 const bigA=Array.from({length:600},(_,i)=>'a'+i).join('\n');
 const bigB=Array.from({length:600},(_,i)=>'b'+i).join('\n');
 const big=changedSections(bigA,bigB);
 assert.equal(big.length,1);
 assert.equal(big[0].lines[0].join('\n'),bigA);
 assert.equal(big[0].lines[1].join('\n'),bigB);
});

test('mobile conflict comparison distinguishes both copies and their missing sections; full notes remain intact', async () => {
 const conflict={originalPath:'Welcome.md',path:'recovery.md',timestamp:'',revision:'r1',hash:'a'};
 const plugin={isSyncing:false,syncEngine:{stats:{...stats,status:'Conflict',conflicts:[conflict]}}};
 const ui=new ConflictView({} as any);
 const main=view(ui,plugin);
 const local='Heading\nDevice link\nCommon paragraph\nEnding';
 const remote='Heading\nDrive link\nCommon paragraph\nEnding\nAttachment link\nNew text';
 (ui as any).app.vault.adapter.read=async (path:string)=>path === 'recovery.md' ? remote : local;
 await ui.onOpen();
 await new Promise(resolve=>setTimeout(resolve,0));
 const deviceCopy=main.querySelector('.tether-review-device')!;
 const driveCopy=main.querySelector('.tether-review-drive')!;
 assert.ok(deviceCopy && driveCopy);
 assert.match(deviceCopy.allText,/Difference 1.*Device link.*Difference 2.*No corresponding text/);
 assert.match(driveCopy.allText,/Difference 1.*Drive link.*Difference 2.*Attachment link/);
 assert.doesNotMatch(deviceCopy.allText,/Common paragraph/);
 assert.doesNotMatch(driveCopy.allText,/Common paragraph/);
 assert.match(main.allText,/keeps the entire chosen note/);
 main.button('Full notes').callback!();
 assert.equal(deviceCopy.querySelector('.tether-review-full-note')!.text,local);
 assert.equal(driveCopy.querySelector('.tether-review-full-note')!.text,remote);
 main.button('Merge').callback!();
 assert.equal(main.walk().find(el=>el.tag === 'textarea')!.value,'Heading\nDevice link\nDrive link\nCommon paragraph\nEnding\nAttachment link\nNew text');
});


test('typing repeatedly keeps the sync button and dashboard in place without flashing tiny upload cards', async () => {
 const plugin={isSyncing:false,settings:{folderId:'root',accessToken:'fake',syncInterval:1},stateManager:{pending:new Map<string,object>(),get:()=>({remoteName:'Testing'})},syncEngine:{stats},manualSync:()=>{clicks++;}};
 let clicks=0;
 const ui=new SyncStatusView({} as any);const main=view(ui,plugin);
 await ui.onOpen();
 const manual=main.button('Sync now');
 const header=main.querySelector('.tether-dashboard-heading');
 const details=main.querySelector('.tether-details');
 for(let i=0;i<5;i++) {
  plugin.stateManager.pending.set('Welcome.md',{});
  ui.updateStats({...stats,status:'Pending'});
  assert.match(main.allText,/Syncing changes/);
  plugin.isSyncing=true;
  const transfer={direction:'upload' as const,path:'Welcome.md',transferred:700,total:700};
  ui.updateStats({...stats,automatic:true,status:'Syncing',totalFiles:1,activeFiles:[{path:'Welcome.md',transfer}],transfer});
  assert.match(main.allText,/Syncing changes/);
  assert.equal(main.querySelector('.tether-progress-card'),undefined);
  assert.equal(main.querySelector('.tether-current-card'),undefined);
  assert.equal(main.querySelector('.tether-pending-value')!.text,'1');
  assert.equal(main.button('Sync now'),manual);
  assert.equal(manual.disabled,false);
  plugin.isSyncing=false;
  plugin.stateManager.pending.clear();
  ui.updateStats({...stats,status:'Synced',lastSync:'Later '+i,activeFiles:[],transfer:undefined});
  assert.match(main.allText,/Up to date/);
  assert.equal(main.querySelector('.tether-last-sync')!.text,'Later '+i);
  assert.equal(main.querySelector('.tether-pending-value')!.text,'0');
  assert.equal(main.querySelector('.tether-dashboard-heading'),header);
  assert.equal(main.querySelector('.tether-details'),details);
  assert.equal(main.button('Sync now'),manual);
 }
 await manual.callback!(); assert.equal(clicks,1);
 plugin.isSyncing=true;
 const transfer={direction:'upload' as const,path:'Video.mp4',transferred:1,total:1024*1024};
 ui.updateStats({...stats,automatic:true,status:'Syncing',totalFiles:1,activeFiles:[{path:'Video.mp4',transfer}],transfer});
 assert.match(main.allText,/Uploading Video.mp4/);
 assert.ok(main.querySelector('.tether-progress-card'));
 assert.equal(main.button('Sync now').disabled,false);
});


test('suggested merge keeps both conflicting variants in order and all common text once', () => {
 assert.equal(proposedMerge('Heading\nLocal edit\nShared\nEnd','Heading\nDrive edit\nShared\nEnd\nNew from Drive'),'Heading\nLocal edit\nDrive edit\nShared\nEnd\nNew from Drive');
 assert.equal(proposedMerge('A\nDevice addition\nB','A\nB\nDrive addition'),'A\nDevice addition\nB\nDrive addition');
 assert.equal(proposedMerge('A\nX\nB','A\nB'),'A\nX\nB');
 assert.equal(proposedMerge('','Only Drive'),'Only Drive');
 assert.equal(proposedMerge('Only device',''),'Only device');
 assert.equal(proposedMerge('A\r\nDevice\r\nB\r\n','A\nDrive\nB\n'),'A\r\nDevice\r\nDrive\r\nB\r\n');
 const a=Array.from({length:600},(_,i)=>i % 2 ? 'Shared '+i : 'Local '+i);
 const b=Array.from({length:600},(_,i)=>i % 2 ? 'Shared '+i : 'Drive '+i);
 const result=proposedMerge(a.join('\n'),b.join('\n'));
 const expected=Array.from({length:600},(_,i)=>i%2 ? 'Shared '+i : 'Local '+i+'\nDrive '+i).join('\n');
 assert.equal(result,expected);
});


test('three-way review stacks only overlapping edits and places independent edits where they belong', () => {
 const base='Heading\nOriginal A\nOriginal B\nOriginal C\nOriginal D\nClosing\n';
 const device='Heading\nDevice A\nOriginal B\nDevice C\nBoth D\nClosing\n';
 const drive='Heading\nOriginal A\nDrive B\nDrive C\nBoth D\nClosing\nCloud addition\n';
 const result=reviewMerge(base,device,drive);
 assert.equal(result.draft,'Heading\nDevice A\nDrive B\nDevice C\nDrive C\nBoth D\nClosing\nCloud addition\n');
 assert.deepEqual(result.conflicts,[{from:[4,4],lines:[['Device C'],['Drive C']]}]);
 assert.equal(proposedMerge(device,drive,base),result.draft);
 assert.deepEqual(reviewMerge('A\nB\nC','A changed\nB\nC','A\nB changed\nC'),{draft:'A changed\nB changed\nC',conflicts:[]});
 assert.deepEqual(reviewMerge('A\nB','A\nDevice insertion\nB','A\nChanged B'),{draft:'A\nDevice insertion\nChanged B',conflicts:[]});
 assert.deepEqual(reviewMerge('A\nB','A\nLocal insertion\nB','A\nDrive insertion\nB'),{draft:'A\nLocal insertion\nDrive insertion\nB',conflicts:[{from:[2,2],lines:[['Local insertion'],['Drive insertion']]}]});
 assert.deepEqual(reviewMerge('A\nB\nC','A\nC','A\nB changed\nC'),{draft:'A\nB changed\nC',conflicts:[{from:[2,2],lines:[[],['B changed']]}]});
 assert.equal(reviewMerge('A\nB','A\nLocal B','A\nLocal B').draft,'A\nLocal B');
 assert.equal(reviewMerge('A\r\nB\r\n','A\r\nLocal B\r\n','A\nRemote B\n').draft,'A\r\nLocal B\r\nRemote B\r\n');
});

test('verified base in review shows only overlapping sections and a correctly merged full draft', async () => {
 const conflict={originalPath:'Note.md',path:'recovery.md',timestamp:'',revision:'r1',hash:'a',baseHash:'base'};
 const base='Header\nOriginal A\nOriginal B\nOriginal C\nClosing';
 const local='Header\nDevice A\nOriginal B\nDevice C\nClosing';
 const remote='Header\nOriginal A\nDrive B\nDrive C\nClosing';
 const plugin={isSyncing:false,syncEngine:{stats:{...stats,status:'Conflict',conflicts:[conflict]},readConflictBase:async()=>base}};
 const ui=new ConflictView({} as any); const main=view(ui,plugin);
 (ui as any).app.vault.adapter.read=async(path:string)=>path==='recovery.md'?remote:local;
 await ui.onOpen(); await new Promise(resolve=>setTimeout(resolve,0));
 assert.match(main.allText,/Only overlapping edits/);
 assert.match(main.allText,/Device C/);assert.match(main.allText,/Drive C/);
 assert.doesNotMatch(main.allText,/Device A|Drive B|Original A|Original B/);
 main.button('Merge').callback!();
 assert.equal(main.walk().find(el=>el.tag==='textarea')!.value,'Header\nDevice A\nDrive B\nDevice C\nDrive C\nClosing');
});


test('hidden JSON conflicts are excluded from the review workspace', async () => {
 const conflict={originalPath:'.obsidian/core-plugins.json',path:'.obsidian/core-plugins (Tether recovery test).json',timestamp:'',revision:'r1',hash:'a'};
 const plugin={isSyncing:false,syncEngine:{stats:{...stats,status:'Conflict',conflicts:[conflict]}}};
 const ui=new ConflictView({} as any);const main=view(ui,plugin);
 await ui.onOpen();
 assert.match(main.allText,/No conflicts to review/);
 assert.doesNotMatch(main.allText,/core-plugins/);
});

test('read-only hidden configuration preview displays exact contents without modifying either copy', async () => {
 const content='{"file-explorer": true, "search": false}';
 const ui=new ConflictFileView({} as any);
 const root=new ElementStub();(ui as any).contentEl=root;
 const read:string[]=[];
 (ui as any).app={vault:{adapter:{stat:async()=>({type:'file',size:content.length}),readBinary:async(path:string)=>{read.push(path);return new TextEncoder().encode(content).buffer;}}}};
 const path='.obsidian/core-plugins.json';
 await ui.setState({path,source:'device',name:'core-plugins.json'},{history:false});
 assert.deepEqual(read,[path]);
 assert.equal(root.querySelector('.tether-preview-text')!.text,content);
 assert.match(root.allText,/Read-only preview/);
 assert.equal(ui.getDisplayText(),'core-plugins.json (Device)');
 assert.deepEqual(ui.getState(),{path,source:'device',name:'core-plugins.json'});
 await ui.setState({path:'../outside.txt',source:'device',name:'invalid'},{history:false});
 assert.equal(read.length,1);assert.match(root.allText,/No file selected/);
});

test('regular Markdown conflict copies open natively in a new tab; unsupported files use the preview tab', async () => {
 const file=new TFile();const opened:any[]=[];const states:any[]=[];const revealed:any[]=[];
 const app:any={vault:{getAbstractFileByPath:()=>file},workspace:{getLeaf:(kind:string)=>{
  assert.equal(kind,'tab');return {openFile:async(file:any,options:any)=>opened.push([file,options]),setViewState:async(state:any)=>states.push(state)};
 },revealLeaf:async(leaf:any)=>revealed.push(leaf)}};
 await openConflictFile(app,'Welcome.md','device','Welcome.md');
 assert.deepEqual(opened,[[file,{active:true}]]);assert.equal(states.length,0);
 await openConflictFile(app,'.obsidian/core-plugins.json','device','core-plugins.json');
 assert.equal(states[0].type,VIEW_TYPE_CONFLICT_FILE);assert.equal(revealed.length,2);
 await assert.rejects(openConflictFile(app,'C:/outside.txt','device','outside'),/Invalid vault file path/);
});


test('open-note warning remains visible and the sidebar stays stable across repeated sync checks', async () => {
 const deferred={path:'Welcome.md',reason:'A newer Drive copy is waiting. Close this note tab so Tether can apply it without interrupting your edits.',action:'close-note' as const};
 const plugin={isSyncing:false,settings:{folderId:'root',accessToken:'fake',syncInterval:1},stateManager:{pending:new Map(),get:()=>({remoteName:'Testing'})},syncEngine:{stats:{...stats,status:'Pending',deferred:[deferred]}}};
 const ui=new SyncStatusView({} as any);const main=view(ui,plugin);
 await ui.onOpen();
 const header=main.querySelector('.tether-dashboard-heading');const details=main.querySelector('.tether-details');
 assert.match(main.allText,/Close a note to finish syncing/);
 assert.match(main.allText,/Close Welcome.md's tab, not Obsidian. Tether will retry automatically/);
 assert.match(main.allText,/A newer Drive copy is waiting/);
 assert.equal(main.querySelector('.tether-pending-value')!.text,'1');
 for(let i=0;i<4;i++) {
  plugin.isSyncing=true;
  const retry={...stats,status:'Syncing',automatic:true,previousWaiting:[deferred],deferred:[]};
  ui.updateStats(retry);
  assert.equal(statusBarLabel(retry,0),'Waiting for note to close');
  assert.match(main.allText,/Close Welcome.md's tab/);
  assert.equal(main.querySelector('.tether-details'),details);
  assert.equal(main.querySelector('.tether-dashboard-heading'),header);
  assert.equal(main.querySelector('.tether-progress-card'),undefined);
  assert.equal(main.querySelector('.tether-pending-value')!.text,'1');
  plugin.isSyncing=false;
  ui.updateStats({...stats,status:'Pending',previousWaiting:undefined,deferred:[deferred]});
  assert.equal(main.querySelector('.tether-dashboard-heading'),header);
 }
 ui.updateStats({...stats,status:'Synced',previousWaiting:undefined,deferred:[]});
 assert.match(main.allText,/Up to date/);
 assert.doesNotMatch(main.allText,/Close Welcome.md|A newer Drive copy/);
 assert.equal(main.querySelector('.tether-pending-value')!.text,'0');
});


test('a mobile review accepts a tap during sync, shows steady feedback, and advances as soon as the choice is saved', async () => {
 const first={originalPath:'Note.md',path:'recovery.md',timestamp:'',revision:'r1',hash:'one'};
 const second={...first,originalPath:'Next.md',hash:'two'};
 let finish!:()=>void, applying!:()=>void, calls=0;
 const pending=new Map<string,any>();
 const gate=new Promise<void>(resolve=>finish=resolve);
 const plugin={isSyncing:true,stateManager:{pending,get:()=>undefined},syncEngine:{stats:{...stats,status:'Syncing',conflicts:[first,second]}},
  applyConflictReview: async (review:any,_choice:any,_draft:any,begin:()=>void)=>{
   calls++; applying=begin; await gate; pending.set(review.path,{review:{choice:'remote'}}); return 'Choice saved. Applying in the background.';
  }};
 const ui=new ConflictView({} as any), main=view(ui,plugin);
 await ui.onOpen(); await new Promise(resolve=>setTimeout(resolve,0));
 const button=main.button('Keep Drive copy');
 assert.equal(button.disabled,false);
 const saving=button.callback!();
 assert.match(main.allText,/Saving your choice/);
 assert.equal(button.disabled,true);
 await button.callback!(); assert.equal(calls,1);
 ui.updateStats({status:'Syncing',conflicts:[]});
 assert.match(main.allText,/Saving your choice/);
 assert.match(main.allText,/Note.md/);
 applying(); assert.match(main.allText,/Saving your choice/);
 finish(); await saving;
 assert.match(main.allText,/Choice saved/);
 assert.equal(plugin.isSyncing,true);
 assert.match(main.allText,/1 choice saved/);
 plugin.isSyncing=false;
 pending.clear(); plugin.syncEngine.stats={...stats,status:'Conflict',conflicts:[second]};
 assert.match(main.allText,/Next.md/);
 assert.equal(main.button('Keep Drive copy').disabled,false);
 ui.updateStats({status:'Synced',conflicts:[]});
 assert.match(main.allText,/No conflicts to review/);
 plugin.isSyncing=true;
 ui.updateStats({status:'Syncing',conflicts:[]});
 assert.match(main.allText,/No conflicts to review/);
 assert.doesNotMatch(main.allText,/Checking for conflicts/);
});

test('a blocked choice retains its conflict and a persistent retry instruction', async()=>{
 const conflict={originalPath:'Note.md',path:'recovery.md',timestamp:'',revision:'r1',hash:'one'};
 const plugin={isSyncing:false,syncEngine:{stats:{...stats,status:'Conflict',conflicts:[conflict]} as any},
  applyConflictReview: async()=>{
   plugin.syncEngine.stats={...stats,status:'Pending',deferred:[{path:'Note.md',reason:'Close the note',action:'close-note'}]};
   throw new Error('Close the original note tab, then choose the copy again.');
  }};
 const ui=new ConflictView({} as any),main=view(ui,plugin);
 await ui.onOpen();await main.button('Keep Drive copy').callback!();
 assert.match(main.allText,/Close the original note tab/);
 assert.equal(main.button('Keep Drive copy').disabled,false);
 ui.updateStats({status:'Syncing',conflicts:[],deferred:[]});
 assert.match(main.allText,/Close the original note tab/);
 assert.match(main.allText,/Note.md/);
});


test('history modal lists dates, respects manual preview mode, safely renders text and confirms restore separately', async () => {
 const old = { id: 'old', modifiedTime: '2026-01-01', size: '40', md5Checksum: 'fake' };
 const snapshot = { path: 'Note.md', rootId: 'vault', localHash: 'hash', file: { id: 'file', headRevisionId: 'current', size: '40', modifiedTime: '2026-01-02' } };
 const requests: any[] = [];
 const history = new VersionHistoryModal({} as any, 'Note.md', {
  snapshot: async () => snapshot as any,
  page: async () => ({ revisions: [old, { ...old, id: 'current', modifiedTime: '2026-01-02' }] }),
  current: async () => new TextEncoder().encode('current text').buffer,
  open: async (_, revision, keep) => { requests.push(['open', revision.id, keep]); return new TextEncoder().encode('<script>alert(1)</script> historical text').buffer; },
  restore: async (_, revision, asCopy) => { requests.push(['restore', revision.id, asCopy]); return 'Note.md'; }
 }, false);
 const content = new ElementStub();
 (history as any).contentEl = content;
 const wait = () => new Promise(resolve => setTimeout(resolve, 0));
 history.onOpen();
 await wait();
 const rows = content.walk().filter(el => el.cls.startsWith('tether-history-row'));
 assert.equal(rows.length, 2);
 assert.equal(rows[0].disabled, false);
 assert.match(rows[0].allText, /Current version/);
 assert.equal(content.walk().find(el => el.tag === 'pre')?.text, 'current text');
 rows[1].fire('click');
 assert.match(content.allText, /kept permanently/);
 assert.deepEqual(requests, []);
 content.button('Preview once').fire('click');
 await wait();
 assert.deepEqual(requests, [['open', 'old', true]]);
 assert.equal(content.walk().find(el => el.tag === 'pre')?.text, '<script>alert(1)</script> historical text');
 assert.equal(content.walk().filter(el => el.tag === 'script').length, 0);
 assert.equal(content.walk().filter(el => el.cls.startsWith('tether-history-row')).length, 2);
 const toggle = content.walk().find(el => el.cls === 'tether-history-toggle')!;
 assert.equal(toggle.tag, 'button');
 assert.equal(content.walk().some(el => el.tag === 'input'), false);
 toggle.fire('click');
 assert.ok(content.walk().some(el => el.cls === 'tether-history-toggle is-on'));
 assert.doesNotMatch(content.allText, /Selected version compared with current Drive version/);
 assert.match(content.allText, /\+1 added/);
 assert.match(content.allText, /-1 removed/);
 assert.match(content.allText, /- <script>alert\(1\)<\/script> historical text/);
 assert.match(content.allText, /\+ current text/);
 content.button('Restore').fire('click');
 assert.match(content.allText, /current Drive revision will first be kept/);
 assert.equal(requests.length, 1);
 content.button('Restore version').fire('click');
 await wait();
 assert.deepEqual(requests, [['open', 'old', true], ['restore', 'old', false]]);
 assert.match(content.allText, /Saved Note.md/);
 history.onClose();
});


test('encrypted sync asks for a password without decrypting Drive', async () => {
 let unlocks = 0;
 const plugin = { settings: {folderId: 'parent', accessToken: 'fake', folderName: 'Vault', syncInterval: 1}, stateManager: {pending: new Map(), get: () => ({remoteName: 'Encrypted vault'})}, syncEngine: {stats: {...stats, status: 'Vault locked'}}, encryptionLocked: () => true, unlockVault: () => {unlocks++;} };
 const ui = new SyncStatusView({} as any);
 const main = view(ui, plugin);
 await ui.onOpen();
 assert.match(main.allText, /Encrypted sync needs password/);
 assert.doesNotMatch(main.allText, /Auto sync on/);
 await main.button('Enter password').callback!();
 assert.equal(unlocks, 1);
});

test('password visibility toggles both creation fields and never changes their values', () => {
 const parent = new ElementStub();
 const passphrase = { type:'password', value:'test passphrase 123' };
 const repeated = { ...passphrase };
 const button = addPassphraseVisibility(parent as any, [passphrase, repeated] as any) as any as ElementStub;
 assert.equal(button.text,'Show password');
 button.fire('click');
 assert.equal(button.text,'Hide password');
 assert.equal(passphrase.type,'text');
 assert.equal(repeated.type,'text');
 button.fire('click');
 assert.equal(button.text,'Show password');
 assert.equal(passphrase.type,'password');
 assert.equal(repeated.type,'password');
 assert.equal(passphrase.value,'test passphrase 123');
 assert.equal(repeated.value,passphrase.value);
 const unlock = addPassphraseVisibility(new ElementStub() as any, [passphrase] as any) as any as ElementStub;
 unlock.fire('click');
 assert.equal(passphrase.type,'text');
 unlock.fire('click');
 assert.equal(passphrase.type,'password');
});
test('conversion progress is visible and disables normal sync', async () => {
 const plugin = { privacyBusy: true, privacyDirection:'encrypt', privacyConversion:{phase:'convert',done:2,total:4,workers:3,active:[]}, settings:{folderId:'parent',accessToken:'fake',folderName:'Vault',syncInterval:1,conversionPending:true},stateManager:{pending:new Map(),get:()=>({remoteName:'Vault'})},syncEngine:{stats:{...stats,status:'Encrypting Drive vault'}} };
 const ui = new SyncStatusView({} as any); const main = view(ui,plugin); await ui.onOpen();
 assert.match(main.allText,/Encrypting Drive vault/);
 assert.match(main.allText,/2 of 4 files converted/);
 assert.equal(main.walk().find(el => el.tag === 'button' && el.cls.includes('tether-manual-sync'))?.disabled,true);
 assert.doesNotMatch(main.allText,/Auto sync on/);
});
test('history diff keeps unchanged context, labels additions and removals, and bounds very large notes', () => {
 assert.deepEqual(historyDiff('Title\nOld\nSame\nBefore','Title\nNew\nSame\nAfter'),[
  {kind:'same',lines:['Title']},{kind:'removed',lines:['Old']},{kind:'added',lines:['New']},{kind:'same',lines:['Same']},
  {kind:'removed',lines:['Before']},{kind:'added',lines:['After']}
 ]);
 assert.deepEqual(historyDiff('', 'new'),[{kind:'added',lines:['new']}]);
 assert.deepEqual(historyDiff('old',''),[{kind:'removed',lines:['old']}]);
 assert.equal(historyDiff('a'.repeat(200000),'b'),undefined);
});
test('history shows verified current head even when Drive lists only older versions and opens a kept version directly', async () => {
 const old={id:'old',modifiedTime:'2026-01-01',size:'3',keepForever:true};
 const current={id:'file',headRevisionId:'head',modifiedTime:'2026-01-02',size:'3'};
 let opens=0;
 const history=new VersionHistoryModal({} as any,'Note.md',{
  snapshot:async()=>({path:'Note.md',rootId:'root',file:current} as any),
  page:async()=>({revisions:[old]}),
  current:async()=>new TextEncoder().encode('new').buffer,
  open:async(_snapshot,revision,keep)=>{ assert.equal(revision.id,'old'); assert.equal(keep,false); opens++; return new TextEncoder().encode('old').buffer; },
  restore:async()=>{throw new Error('unexpected restore');}
 });
 const content=new ElementStub(); (history as any).contentEl=content;
 const wait=()=>new Promise(resolve=>setTimeout(resolve,0));
 history.onOpen(); await wait();
 assert.equal(content.walk().find(el=>el.tag==='pre')?.text,'new');
 const rows=content.walk().filter(el=>el.cls.startsWith('tether-history-row'));
 assert.equal(rows.length,2);
 rows[1].fire('click'); await wait();
 assert.equal(opens,1);
 assert.equal(content.walk().find(el=>el.tag==='pre')?.text,'old');
 assert.equal(content.walk().filter(el=>el.cls.startsWith('tether-history-row')).length,2);
 history.onClose();
});
test('history opens older versions by selection automatically, without prompting, and lets users opt out', async () => {
 const snapshot={path:'Note.md',rootId:'vault',file:{id:'file',headRevisionId:'head',size:'3',modifiedTime:'2026-01-03',properties:{tetherCrypt:'encrypted-header'}}};
 const old=[{id:'a',modifiedTime:'2026-01-02',size:'3'},{id:'b',modifiedTime:'2026-01-01',size:'3'}];
 const calls:any[]=[];
 let saved=true;
 const history=new VersionHistoryModal({} as any,'Note.md',{
  snapshot:async()=>snapshot as any,
  page:async()=>({revisions:old}),
  current:async()=>new TextEncoder().encode('new').buffer,
  setAutoKeep:async enabled=>{saved=enabled;calls.push(['consent',enabled]);},
  open:async(_,version,keep,onProtection)=>{calls.push(['open',version.id,keep]);onProtection?.(version.id==='a'?'readable':'encrypted');return new TextEncoder().encode(version.id).buffer;},
  restore:async()=>{throw new Error('unexpected restore');}
 });
 const content=new ElementStub(); (history as any).contentEl=content;
 const wait=()=>new Promise(resolve=>setTimeout(resolve,0));
 history.onOpen(); await wait();
 assert.deepEqual(calls,[], 'listing history never pins versions');
 let rows=content.walk().filter(el=>el.cls.startsWith('tether-history-row'));
 rows[1].fire('click'); await wait();
 assert.equal(saved,true); assert.deepEqual(calls,[['open','a',true]]);
 assert.doesNotMatch(content.allText,/Open older versions automatically|Always open on selection/);
 assert.match(content.allText,/permanently in Drive/);
 assert.equal(content.walk().find(el=>el.tag==='pre')?.text,'a');
 assert.match(content.allText,/Historical version stored without Tether encryption/);
 rows=content.walk().filter(el=>el.cls.startsWith('tether-history-row')); rows[2].fire('click'); await wait();
 assert.deepEqual(calls,[['open','a',true],['open','b',true]]);
 assert.equal(content.walk().find(el=>el.tag==='pre')?.text,'b');
 assert.doesNotMatch(content.allText,/authenticated on this device|Historical version stored without Tether encryption/);
 content.button('Turn off auto previews').fire('click'); await wait(); assert.equal(saved,false);
 history.onClose();
 assert.equal((history as any).preview,undefined);
 assert.equal((history as any).currentText,undefined);
});

test('conversion progress shows completed files and all active transfers with percentages', () => {
	const panel = new ElementStub();
	renderConversionProgress(panel as any, { phase:'convert', done:25, total:100, workers:3, active:[
		{id:'a',name:'A.md',transferred:50,total:100}, {id:'b',name:'B.bin',transferred:10,total:100}, {id:'c',name:'C.pdf'}
	]});
	assert.match(panel.allText, /25 of 100 files converted/);
	assert.match(panel.allText, /25%/);
	assert.match(panel.allText, /3 files converting/);
	assert.match(panel.allText, /A.md 50%/);
	assert.match(panel.allText, /B.bin 10%/);
	assert.match(panel.allText, /C.pdf Preparing/);
	assert.equal(panel.walk().filter(el=>el.tag==='progress').length,4);
	renderConversionProgress(panel as any,{phase:'verify',done:100,total:100,workers:3,active:[]});
	assert.match(panel.allText,/Verifying Drive files/);
	assert.doesNotMatch(panel.allText,/A.md/);
});

test('checking Drive encryption visibly reports the returned mode or error and waits for current sync', async () => {
	let active = true, adopted = false, updates: string[] = [];
	const root = {id:'root-id',name:'Test',mimeType:'application/vnd.google-apps.folder',modifiedTime:'2026-01-01',properties:{tetherSync:'2'}};
	const plugin:any = {
		privacyBusy:false, privacyChecking:false, disposed:false,
		stateManager:{get:()=>({driveId:'root-id'})},
		activeSync:Promise.resolve().then(()=>{active=false;plugin.activeSync=undefined;}),
		clearAutomaticSyncTimers(){}, refreshStatusViews(){updates.push(plugin.privacyStatus);}, wakeSync(){},
		ensureValidSession:async()=>true, client:{getRawFile:async()=>{assert.equal(active,false);return root;}},
		adoptPrivacyMode:async()=>{adopted=true;}
	};
	await (TetherPlugin.prototype as any).checkDriveEncryption.call(plugin);
	assert.ok(adopted);
	assert.match(updates[0], /Checking Google Drive/);
	assert.match(plugin.privacyStatus,/Drive reports readable mode/);
	assert.equal(plugin.privacyChecking,false);
	plugin.client.getRawFile=async()=>{throw Error('Network unavailable');};
	await assert.rejects((TetherPlugin.prototype as any).checkDriveEncryption.call(plugin),/Network unavailable/);
	assert.match(plugin.privacyStatus,/Could not check Drive/);
	assert.equal(plugin.privacyBusy,false);
});

test('automatic resume never initiates an unmarked or different Drive conversion', async () => {
	const config = {salt:'a'.repeat(32),verifier:'b'.repeat(64)};
	let adopted = 0, remembered = 0;
	const root:any = {id:'root-id',name:'Test',mimeType:'application/vnd.google-apps.folder',parents:['parent'],modifiedTime:'2026-01-01',properties:{tetherSync:'2'}};
	const plugin:any = {
		privacyBusy:false, disposed:false, settings:{folderId:'parent',accessToken:'fake',initialPullComplete:true,conversionPending:true,conversionAutoResume:true,
			conversionResume:{rootId:root.id,direction:'encrypt',config}},
		stateManager:{get:()=>({driveId:root.id})}, clearAutomaticSyncTimers(){}, refreshStatusViews(){}, wakeSync(){},
		ensureValidSession:async()=>true, client:{getRawFile:async()=>root},
		adoptPrivacyMode:async()=>{adopted++;}, rememberTrustedDevice:async()=>{remembered++;}
	};
	await (TetherPlugin.prototype as any).changeDriveEncryption.call(plugin,'encrypt',true);
	root.properties={tetherSync:'4',tetherMigration:'decrypt',tetherSalt:config.salt,tetherVerify:config.verifier};
	await (TetherPlugin.prototype as any).changeDriveEncryption.call(plugin,'encrypt',true);
	assert.equal(adopted,2);
	assert.equal(remembered,0);
	assert.equal(plugin.privacyBusy,false);
});


test('review compatibility: historical text and setup URI use selectable text, and switch uses logical positioning', () => {
 const history = readFileSync('ui/history-modal.ts', 'utf8');
 const setup = readFileSync('ui/setup-guide.ts', 'utf8');
 const css = readFileSync('styles.css', 'utf8');
 for (const source of [history, setup]) {
  assert.doesNotMatch(source, /navigator\.clipboard/);
  assert.match(source, /showSelectableText\(this\.app/);
 }
 assert.doesNotMatch(css, /:dir\(/);
 assert.match(css, /tether-history-toggle\.is-on \.tether-history-switch-track::before \{ inset-inline-start: 14px; \}/);
});

test('new link setup preselects other plugin data and discloses credential risk before any selection',async()=>{
 const calls:{id:string,enabled:boolean}[]=[];
 const client={listFolders:async(id:string)=>id==='root'?[{id:'abc',name:'Vault'}]:[]};
 const picker=new FolderSuggestModal({} as any,client as any,(file,enabled)=>{calls.push({id:file.id,enabled});},'existing');
 const main=new ElementStub();(picker as any).contentEl=main;
 await picker.onOpen();
 assert.equal(main.querySelector('.tether-picker-plugin-data-toggle')!.checked,true);
 assert.match(main.allText,/sign-in tokens, API keys/);
 assert.match(main.allText,/Turn it off before connecting/);
 assert.match(main.allText,/Confirming the folder applies this choice/);
 assert.deepEqual(calls,[]);
 await main.button('Use this vault').callback!();assert.deepEqual(calls,[],'root cannot be confirmed');
 await main.button('Open').callback!();assert.deepEqual(calls,[],'navigation cannot link');
 await main.button('Use this vault').callback!();assert.deepEqual(calls,[{id:'abc',enabled:true}]);
});

test('setup opt-out persists while browsing; prior opt-out is preserved on setup retry',async()=>{
 const calls:boolean[]=[];
 const client={listFolders:async(id:string)=>id==='root'?[{id:'abc',name:'Vault'}]:[]};
 const picker=new FolderSuggestModal({} as any,client as any,(_,enabled)=>{calls.push(enabled);},'new');
 const main=new ElementStub();(picker as any).contentEl=main;await picker.onOpen();
 const option=main.querySelector('.tether-picker-plugin-data-toggle')!;
 option.checked=false;option.fire('change');
 await main.button('Open').callback!();
 assert.equal(main.querySelector('.tether-picker-plugin-data-toggle')!.checked,false);
 await main.button('Back').callback!();assert.equal(main.querySelector('.tether-picker-plugin-data-toggle')!.checked,false);
 assert.deepEqual(calls,[]);
 await main.button('Create vault here').callback!();assert.deepEqual(calls,[false]);
 const retry=new FolderSuggestModal({} as any,client as any,(_,enabled)=>{calls.push(enabled);},'new',false);
 (retry as any).contentEl=new ElementStub();await retry.onOpen();
 assert.equal((retry as any).contentEl.querySelector('.tether-picker-plugin-data-toggle').checked,false);
 const fresh=new FolderSuggestModal({} as any,client as any,()=>{},'new');
 (fresh as any).contentEl=new ElementStub();await fresh.onOpen();
 assert.equal((fresh as any).contentEl.querySelector('.tether-picker-plugin-data-toggle').checked,true);
});
test('upgrade disclosure is preselected and requires explicit continue or keep-off',()=>{
 const decisions:boolean[]=[];
 const render=()=>{const e=new ElementStub();renderOtherPluginDataConsent(e as any,v=>decisions.push(v));return e;};
 let screen=render();
 assert.equal(screen.querySelector('.tether-other-plugin-consent-toggle')!.checked,true);
 assert.match(screen.allText,/sign-in tokens, API keys/);
 assert.deepEqual(decisions,[]);
 screen.button('Continue').callback!();assert.deepEqual(decisions,[true]);
 screen=render();screen.querySelector('.tether-other-plugin-consent-toggle')!.checked=false;
 screen.button('Continue').callback!();assert.deepEqual(decisions,[true,false]);
 screen=render();screen.button('Keep off').callback!();assert.deepEqual(decisions,[true,false,false]);
});
