/**
 * OAuth scopes in plain words, for the card that asks a person to sign in
 * again for a permission an app's server says its sign-in lacks
 * (`insufficient_scope`, wiki features/mcp-support). Worded as the
 * providers' own consent screens put them, shorter. A scope not listed is
 * shown as itself.
 */
const GOOGLE = 'https://www.googleapis.com/auth/';

const GOOGLE_SCOPES: Record<string, string> = {
  'gmail.readonly': 'Read your Gmail messages and settings',
  'gmail.metadata': 'See your Gmail message headers and labels',
  'gmail.modify': 'Read, send and organize your Gmail',
  'gmail.compose': 'Draft and send Gmail messages',
  'gmail.send': 'Send email as you',
  'gmail.insert': 'Add messages to your Gmail',
  'gmail.labels': 'Manage your Gmail labels',
  'gmail.settings.basic': 'Manage your Gmail filters and settings',
  'gmail.settings.sharing': 'Manage Gmail forwarding and delegates',
  'drive': 'See, edit and delete all your Google Drive files',
  'drive.readonly': 'See and download your Google Drive files',
  'drive.file': 'Use the Drive files opened or made with this app',
  'drive.metadata.readonly': 'See your Google Drive file list',
  'calendar': 'Manage your Google calendars',
  'calendar.readonly': 'See your Google calendars',
  'calendar.events': 'Manage your calendar events',
  'calendar.events.readonly': 'See your calendar events',
  'documents': 'Manage your Google Docs',
  'documents.readonly': 'See your Google Docs',
  'spreadsheets': 'Manage your Google Sheets',
  'spreadsheets.readonly': 'See your Google Sheets',
  'presentations': 'Manage your Google Slides',
  'presentations.readonly': 'See your Google Slides',
  'chat.messages': 'Send and manage your Google Chat messages',
  'chat.messages.readonly': 'Read your Google Chat messages',
  'chat.spaces': 'Manage your Google Chat spaces',
  'chat.spaces.readonly': 'See your Google Chat spaces',
  'tasks': 'Manage your Google Tasks',
  'tasks.readonly': 'See your Google Tasks',
  'contacts': 'Manage your contacts',
  'contacts.readonly': 'See your contacts',
  'userinfo.email': 'See your email address',
  'userinfo.profile': 'See your name and photo',
};

const OTHER_SCOPES: Record<string, string> = {
  'https://mail.google.com/': 'Full access to your Gmail, deleting included',
  openid: 'Confirm who you are', email: 'See your email address', profile: 'See your name and photo',
  offline_access: 'Keep access while you are away',
  // GitHub's OAuth scopes.
  repo: 'Read and change your repositories, private ones included',
  public_repo: 'Read and change your public repositories',
  'read:org': 'See your organizations and teams',
  'write:org': 'Manage your organizations\' membership',
  'admin:org': 'Administer your organizations',
  workflow: 'Change GitHub Actions workflows',
  gist: 'Create gists',
  notifications: 'Read your notifications',
  user: 'Change your profile',
  'read:user': 'See your profile',
  'user:email': 'See your email addresses',
  project: 'Manage your projects',
  'read:project': 'See your projects',
  delete_repo: 'Delete repositories',
};

/** A scope in plain words, or undefined when tavya does not know it. */
export function scopeLabel(scope: string): string | undefined {
  if (scope.startsWith(GOOGLE)) return GOOGLE_SCOPES[scope.slice(GOOGLE.length)];
  return OTHER_SCOPES[scope];
}

/** Each scope with its plain words (the scope itself where none are known). */
export const scopeLabels = (scopes: readonly string[]) => scopes.map((scope) => ({ scope, label: scopeLabel(scope) ?? scope }));

/** The space-separated scopes of a challenge or a sign-in, deduplicated (bounded: a server's words). */
export const scopeList = (value: string | undefined): string[] =>
  [...new Set((value ?? '').split(/\s+/).filter((scope) => scope && scope.length <= 300))].slice(0, 20);
