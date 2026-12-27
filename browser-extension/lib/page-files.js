// The page side of giving a page files (upload_file): functions that run in the page, compiled by CDP from their
// source (Runtime.callFunctionOn), never imported by it. Shared by the extension and tavya's browser on a person's
// computer (driver.js) and tavya's cloud browser (src/autonomy/chrome-cdp-launcher.mjs, which ships this file
// beside it), so one page takes a file the same way in all three. Plain JavaScript, no imports.

// A file the agent sends is `{name, type, data}` (data: base64), or, in tavya's browser on a person's computer, a file
// already streamed to that computer (`{path}`: upload_file's large files, src/relay/transfers.mjs). It reaches the page the way a person's choice
// would, through whichever door the page has (commands.js upload_file tries them in this order):
// 1. a file input: the node itself, the input its <label> names, or the one input inside it (a drop zone's own,
//    react-dropzone's, in open shadow roots too): its files are set (DataTransfer), and it fires input and change;
// 2. a button that opens a file chooser (the Chrome Web Store's "Select file", whose input is hidden): clicked,
//    and the chooser it opens (Page.fileChooserOpened, with the input's node) is answered with the files;
// 3. a button whose page asks with showOpenFilePicker() (the File System Access API: its chooser names no input,
//    and CDP cannot answer it): for that click only, the page's showOpenFilePicker gives real file handles
//    (written into the site's own private file system, OPFS, under tavya-uploads/);
// 4. a drop zone that takes files only when they are dropped: dragenter, dragover and drop on it, with the files.

/** The file input behind a node (this = the node, in an isolated world): itself, its label's control, or the one inside it. */
export function FILE_INPUT_OF() {
  const isFile = (e) => e instanceof HTMLInputElement && Reflect.get(HTMLInputElement.prototype, 'type', e) === 'file';
  const el = this instanceof Element ? this : Reflect.get(Node.prototype, 'parentElement', this);
  if (!el) return null;
  if (isFile(el)) return el;
  const label = Element.prototype.closest.call(el, 'label');
  const control = label && Reflect.get(HTMLLabelElement.prototype, 'control', label);
  if (isFile(control)) return control;
  const found = [];
  const walk = (root) => {
    for (const e of (root instanceof ShadowRoot ? DocumentFragment : Element).prototype.querySelectorAll.call(root, '*')) {
      if (isFile(e)) found.push(e);
      const shadow = Reflect.get(Element.prototype, 'shadowRoot', e);
      if (shadow) walk(shadow);
    }
  };
  walk(el);
  const own = Reflect.get(Element.prototype, 'shadowRoot', el);
  if (own) walk(own);
  return found.length === 1 ? found[0] : null;
}

/**
 * Make Files of `files` ({name, type, data: base64}); a function of its own so a page world can run it too. Files on
 * the person's computer (tavya's browser there: a large upload, streamed to it first) come as a file input of this
 * world that Chrome itself gave them to (driver.js callWithFiles, DOM.setFileInputFiles): its Files read from disk
 * as the page reads them, so none of their bytes is held here.
 */
export function FILES_OF(files) {
  if (files instanceof HTMLInputElement) return Array.from(Reflect.get(HTMLInputElement.prototype, 'files', files) ?? []);
  return files.map((file) => {
    const binary = atob(file.data);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new File([bytes], file.name, { type: file.type || 'application/octet-stream', lastModified: Date.now() });
  });
}

/** Set a file input's files (this = the input, in an isolated world): what it took, or why not. */
export function SET_FILES(made) {
  const input = this;
  if (!(input instanceof HTMLInputElement) || Reflect.get(HTMLInputElement.prototype, 'type', input) !== 'file') return { error: 'not_file_input' };
  if (Reflect.get(HTMLInputElement.prototype, 'disabled', input)) return { error: 'disabled' };
  const multiple = Reflect.get(HTMLInputElement.prototype, 'multiple', input);
  if (made.length > 1 && !multiple) return { error: 'single' };
  const transfer = new DataTransfer();
  for (const file of made) transfer.items.add(file);
  Reflect.set(HTMLInputElement.prototype, 'files', transfer.files, input);
  input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
  return { count: Reflect.get(HTMLInputElement.prototype, 'files', input).length, accept: Reflect.get(HTMLInputElement.prototype, 'accept', input), multiple };
}

/** Drop files on a node (this = it): dragenter, dragover and drop where a person would let go (its centre). Whether the page took them. */
export function DROP_FILES(made) {
  const el = this instanceof Element ? this : this.parentElement;
  if (!el) return { error: 'gone' };
  Element.prototype.scrollIntoView.call(el, { block: 'center', inline: 'center' });
  const box = Element.prototype.getBoundingClientRect.call(el);
  const clientX = box.left + box.width / 2, clientY = box.top + box.height / 2;
  // The innermost element under that point, when it is part of the drop zone (a real drop lands there and bubbles up).
  const under = el.ownerDocument.elementFromPoint(clientX, clientY);
  const target = under && (under === el || Node.prototype.contains.call(el, under)) ? under : el;
  const transfer = new DataTransfer();
  for (const file of made) transfer.items.add(file);
  const fire = (type) => {
    const event = new DragEvent(type, { bubbles: true, cancelable: true, composed: true, clientX, clientY, dataTransfer: transfer });
    target.dispatchEvent(event);
    return event.defaultPrevented;
  };
  fire('dragenter');
  const over = fire('dragover');
  const dropped = fire('drop');
  return { took: over || dropped, count: transfer.files.length };
}

/**
 * For the next call of showOpenFilePicker() in the node's window (this = the node, in the page's own world: its
 * window's function is the one the page calls), within `ms`: real file handles of `files`, written into the site's
 * origin private file system (tavya-uploads/<name>). The page's own function comes back at once after that call, or
 * after `ms`. Returns an object whose `used` says whether the page asked (read with `pickerUsed`).
 */
export function ARM_PICKER(made, ms) {
  const win = (this instanceof Node ? this.ownerDocument : document).defaultView;
  const state = { used: false, done: false, error: '' };
  if (typeof win.showOpenFilePicker !== 'function') return state;
  // Its own property on a window ([Global]); else on a prototype, and the one put on the window goes again.
  const original = Object.getOwnPropertyDescriptor(win, 'showOpenFilePicker');
  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    if (original) Object.defineProperty(win, 'showOpenFilePicker', original); else delete win.showOpenFilePicker;
  };
  const picker = { showOpenFilePicker(options = {}) {
    restore();
    state.used = true;
    return (async () => {
      if (made.length > 1 && !options?.multiple) throw new DOMException('The page asked for one file only.', 'AbortError');
      const root = await win.navigator.storage.getDirectory();
      const folder = await root.getDirectoryHandle('tavya-uploads', { create: true });
      const handles = [];
      for (const file of made) {
        const handle = await folder.getFileHandle(file.name, { create: true });
        const writable = await handle.createWritable();
        await writable.write(file);
        await writable.close();
        handles.push(handle);
      }
      state.done = true;
      return handles;
    })().catch((error) => { state.error = String(error?.message ?? error); throw error; });
  } }.showOpenFilePicker;
  Object.defineProperty(win, 'showOpenFilePicker', { configurable: true, enumerable: true, writable: true, ...original, value: picker });
  setTimeout(restore, ms);
  state.restore = restore;
  return state;
}

/** `fn(made, …rest)` as a function of `(files, …rest)`: the agent's files made into Files in the page first (FILES_OF).
 *  Composed as one declaration, which CDP compiles itself (no eval: a page's CSP has no say). */
export const withFiles = (fn) => `function (files, ...rest) { return (${fn}).call(this, (${FILES_OF})(files), ...rest); }`;

