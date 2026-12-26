import { ItemView, TFile, WorkspaceLeaf, type App, type ViewStateResult } from 'obsidian';

export const VIEW_TYPE_CONFLICT_FILE = 'tether-conflict-file-view';
type CopySource = 'device' | 'drive';
const MAX_PREVIEW_BYTES = 1024 * 1024;
const nativeFile = /\.(?:md|canvas|pdf|png|jpe?g|gif|webp|svg|bmp|avif|mp3|wav|ogg|m4a|flac|mp4|webm|mov)$/i;
const validPath = (path: string) => !!path && !/^[\\/]|[:\\\0]/.test(path) && !path.split('/').some(part => !part || part === '.' || part === '..');

// A hidden configuration file is not necessarily a TFile in Obsidian's index.
// Open supported visible files natively; use a separate read-only tab otherwise.
export async function openConflictFile(app: App, path: string, source: CopySource, name: string) {
 if (!validPath(path)) throw new Error('Invalid vault file path.');
 const file=app.vault.getAbstractFileByPath(path);
 const leaf=app.workspace.getLeaf('tab');
 if (file instanceof TFile && nativeFile.test(path)) {
  try { await leaf.openFile(file,{active:true}); await app.workspace.revealLeaf(leaf); return; }
  catch { /* Obsidian has no viewer for this file; open the preview on the same new leaf. */ }
 }
 await leaf.setViewState({type:VIEW_TYPE_CONFLICT_FILE,active:true,state:{path,source,name}});
 await app.workspace.revealLeaf(leaf);
}

export class ConflictFileView extends ItemView {
 private path='';
 private source:CopySource='device';
 private name='';
 private generation=0;
 constructor(leaf:WorkspaceLeaf){super(leaf);}
 getViewType(){return VIEW_TYPE_CONFLICT_FILE;}
 getIcon(){return 'file-text';}
 getDisplayText(){return this.name ? this.name+' ('+(this.source==='drive'?'Drive':'Device')+')' : 'Tether file preview';}
 getState(){return {path:this.path,source:this.source,name:this.name};}
 async setState(state:unknown,result:ViewStateResult){
  const next=state as {path?:unknown;source?:unknown;name?:unknown} | null;
  this.path=typeof next?.path==='string' && validPath(next.path) ? next.path : '';
  this.source=next?.source==='drive'?'drive':'device';
  this.name=typeof next?.name==='string' ? next.name : this.path.split('/').pop() || '';
  result.history=true;
  await this.render();
 }
 async onOpen(){await this.render();}
 async onClose(){this.generation++;}
 private async render(){
  const generation=++this.generation;
  const container=this.contentEl;
  container.empty();container.addClass('tether-conflict-file');
  if(!this.path){container.createEl('p',{text:'No file selected.'});return;}
  container.createEl('h3',{text:this.name || this.path.split('/').pop()});
  container.createEl('p',{text:(this.source==='drive'?'Google Drive copy':'This device')+' · Read-only preview',cls:'tether-muted'});
  container.createEl('p',{text:this.path,cls:'tether-muted tether-preview-path'});
  const body=container.createDiv({cls:'tether-preview-content',text:'Loading file...'});
  try {
   const adapter=this.app.vault.adapter;
   const stat=await adapter.stat(this.path);
   if(generation!==this.generation)return;
   if(!stat || stat.type!=='file'){body.setText('This copy is no longer available.');return;}
   if(stat.size>MAX_PREVIEW_BYTES){body.setText('This file is too large for the built-in text preview.');return;}
   const bytes=await adapter.readBinary(this.path);
   if(generation!==this.generation)return;
   if(bytes.byteLength>MAX_PREVIEW_BYTES){body.setText('This file is too large for the built-in text preview.');return;}
   let text:string;
   try{text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);if(text.includes('\0'))throw new Error('Binary file');}
   catch{body.setText('This file type does not have a built-in text preview.');return;}
   body.empty();
   body.createEl('pre',{cls:'tether-preview-text',text:text || '(Empty file)',attr:{'aria-label':'File contents'}});
  }catch{if(generation===this.generation)body.setText('Could not read this copy.');}
 }
}
