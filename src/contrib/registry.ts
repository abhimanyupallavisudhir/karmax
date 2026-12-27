import { MANIFESTS, WorkflowManifest, UiContribution, CommandDecl, EventSchemaDecl, manifest, resolveRequires } from './manifests.js';

/**
 * The contribution system (SPEC §10.1). The host implements a protocol, not a
 * catalog of anticipated workflows: workflows contribute typed slot
 * contributions, commands, and event schemas into named host extension points.
 * The registry aggregates the active set the UI binds to.
 */
export class ContributionRegistry {
  /** Active workflow names (a project may enable a subset; defaults to all bundled). */
  private active = new Set<string>(MANIFESTS.filter((m) => m.kind !== 'coordinator').map((m) => m.name));

  setActive(names: string[]) {
    this.active = new Set(resolveRequires(names));
  }

  activeManifests(): WorkflowManifest[] {
    return MANIFESTS.filter((m) => this.active.has(m.name) || m.kind === 'coordinator');
  }

  slots(slot?: UiContribution['slot']): { workflow: string; contribution: UiContribution }[] {
    const out: { workflow: string; contribution: UiContribution }[] = [];
    for (const m of this.activeManifests()) {
      for (const c of m.ui) if (!slot || c.slot === slot) out.push({ workflow: m.name, contribution: c });
    }
    return out;
  }

  /** The command/keymap registry — the substrate for keyboard navigation (§10.1). */
  commands(): (CommandDecl & { workflow: string })[] {
    const seen = new Map<string, CommandDecl & { workflow: string }>();
    // core commands first
    for (const c of CORE_COMMANDS) seen.set(c.id, { ...c, workflow: 'core' });
    for (const m of this.activeManifests()) {
      for (const c of m.commands) if (!seen.has(c.id)) seen.set(c.id, { ...c, workflow: m.name });
    }
    return [...seen.values()];
  }

  eventSchemas(): (EventSchemaDecl & { workflow: string })[] {
    const out: (EventSchemaDecl & { workflow: string })[] = [];
    for (const m of this.activeManifests()) for (const e of m.events) out.push({ ...e, workflow: m.name });
    return out;
  }

  manifest = manifest;
}

/** Core commands the host registers (keyboard navigation; SPEC §10.1, §10.3). */
export const CORE_COMMANDS: CommandDecl[] = [
  { id: 'nav.newTask', title: 'New task from template', keybinding: 'n' },
  { id: 'nav.newTaskDefault', title: 'New task', keybinding: 'N' },
  { id: 'nav.ask', title: 'Ask tavya', keybinding: 'A' },
  // In Files: Ask about / a task with what is picked or open (wiki features/project-files § Ask and tasks on files).
  { id: 'files.ask', title: 'Ask about this', keybinding: 'A' },
  { id: 'files.newTask', title: 'Start a task with it', keybinding: 'N' },
  { id: 'nav.search', title: 'Search', keybinding: '/' },
  { id: 'compose.voice', title: 'Dictate', keybinding: 'meta+shift+S' },
  { id: 'nav.home', title: 'Go home', keybinding: 'g H' },
  { id: 'nav.tasks', title: 'Go to tasks', keybinding: 'g t' },
  { id: 'nav.queue', title: 'Go to queues', keybinding: 'g q' },
  { id: 'nav.insights', title: 'Go to insights', keybinding: 'g I' },
  { id: 'nav.settings', title: 'Go to project settings', keybinding: 'g s' },
  { id: 'nav.files', title: 'Go to project files', keybinding: 'g f' },
  { id: 'nav.wiki', title: 'Go to project Memory', keybinding: 'g w' },
  { id: 'files.address', title: 'Type a path', keybinding: 'g l' },
  { id: 'files.newFile', title: 'New file', keybinding: 'T' },
  { id: 'files.newFolder', title: 'New folder', keybinding: 'F' },
  { id: 'files.upload', title: 'Upload', keybinding: 'U' },
  { id: 'files.edit', title: 'Edit file', keybinding: 'E' },
  { id: 'files.terminal', title: 'Terminal', keybinding: 'ctrl+`' },
  // The Files keyboard (wiki features/project-files § Keyboard); the moves (arrows, Home/End, PgUp/PgDn, with Shift) are the console's grammar.
  { id: 'files.filter', title: 'Filter this folder', keybinding: '/' },
  { id: 'files.search', title: 'Search files', keybinding: 'S' },
  { id: 'files.artifacts', title: 'Artifacts', keybinding: 'g a' },
  { id: 'files.bookmark', title: 'Bookmark', keybinding: 'B' },
  { id: 'files.versions', title: 'Versions', keybinding: 'V' },
  { id: 'files.restore', title: 'Restore', keybinding: 'R' },
  { id: 'files.deleteForever', title: 'Delete forever', keybinding: 'Delete' },
  { id: 'files.open', title: 'Open', keybinding: 'Enter' },
  { id: 'files.up', title: 'Up a folder', keybinding: 'Backspace' },
  { id: 'files.back', title: 'Back', keybinding: 'alt+ArrowLeft' },
  { id: 'files.forward', title: 'Forward', keybinding: 'alt+ArrowRight' },
  { id: 'files.preview', title: 'Preview', keybinding: 'Space' },
  { id: 'files.select', title: 'Select', keybinding: 'shift+Space' },
  { id: 'files.selectAll', title: 'Select all', keybinding: 'meta+a' },
  { id: 'files.clearName', title: 'Clear the typed name', keybinding: 'Escape' },
  { id: 'files.deselect', title: 'Clear the selection', keybinding: 'Escape' },
  { id: 'files.clearFilter', title: 'Clear the filter', keybinding: 'Escape' },
  { id: 'files.leaveList', title: 'Leave the file list', keybinding: 'Escape' },
  { id: 'files.close', title: 'Back to the folder', keybinding: 'Escape' },
  { id: 'files.copy', title: 'Copy', keybinding: 'meta+c' },
  { id: 'files.cut', title: 'Cut', keybinding: 'meta+x' },
  { id: 'files.paste', title: 'Paste', keybinding: 'meta+v' },
  { id: 'files.delete', title: 'Delete', keybinding: 'Delete' },
  { id: 'files.rename', title: 'Rename', keybinding: 'F2' },
  { id: 'files.nextFile', title: 'Next file', keybinding: 'j' },
  { id: 'files.prevFile', title: 'Previous file', keybinding: 'k' },
  // The Status keyboard (wiki features/task-status § Keyboard): the focused item of the Status tab or the rail's card.
  { id: 'status.reply', title: 'Reply', keybinding: 'r' },
  { id: 'status.check', title: 'Tick, or mark as seen', keybinding: 'x' },
  { id: 'status.putAway', title: 'Put away', keybinding: 'e' },
  { id: 'status.attachments', title: 'Open attachments', keybinding: 'o' },
  { id: 'status.nextSection', title: 'Next section', keybinding: '}' },
  { id: 'status.prevSection', title: 'Previous section', keybinding: '{' },
  { id: 'nav.orgwiki', title: 'Go to organization Memory', keybinding: 'g W' },
  { id: 'nav.global', title: 'Go to organization settings', keybinding: 'g S' },
  { id: 'nav.projects', title: 'Go to projects', keybinding: 'g P' },
  { id: 'nav.newProject', title: 'New project', keybinding: 'p n' },
  { id: 'nav.searchProjects', title: 'Search projects', keybinding: 'p /' },
  { id: 'nav.profile', title: 'Go to your profile', keybinding: 'g A' },
  { id: 'nav.notifications', title: 'Go to inbox', keybinding: 'g N' },
  { id: 'nav.vault', title: 'Go to passwords & payments', keybinding: 'g V' },
  { id: 'view.save', title: 'Save search as view', keybinding: 'v s' },
  { id: 'nav.close', title: 'Close panel', keybinding: 'Escape' },
  { id: 'nav.commandPalette', title: 'Command palette', keybinding: 'meta+k' },
  { id: 'help.keyboard', title: 'Keyboard shortcuts', keybinding: '?' },
];
