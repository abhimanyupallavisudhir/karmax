import { describe, expect, it } from 'vitest';
import { appDisplayName } from '../src/domain/app-catalogue.js';

/** What a person reads for an app account: the app's own name, never a slug or an API's host. */
describe('the name of an account’s app', () => {
  const mcp = (url: string, label = new URL(url).hostname) => ({ toolkit: `mcp:${label}`, label, mcp: { url } });
  it.each([
    [{ toolkit: 'gmail', label: 'gmail' }, 'Gmail'],
    [{ toolkit: 'googlecalendar', label: 'googlecalendar' }, 'Google Calendar'],
    [{ toolkit: 'googlesheets', label: 'googlesheets' }, 'Google Sheets'],
    [{ toolkit: 'jira', label: 'jira' }, 'Jira'],
    [{ toolkit: 'google_search_console', label: 'google_search_console' }, 'Google Search Console'],
    [{ toolkit: 'firebase', label: 'firebase' }, 'Firebase'],
    [mcp('https://gmailmcp.googleapis.com/mcp'), 'Gmail'],
    [mcp('https://drivemcp.googleapis.com/mcp'), 'Google Drive'],
    [mcp('https://api.githubcopilot.com/mcp'), 'GitHub'],
    [mcp('https://mcp.stripe.com', 'com.stripe/mcp'), 'Stripe'],
    // One tavya does not know is named by whose server it is, or by its registry title.
    [mcp('https://mcp.cloudflare.com/mcp'), 'cloudflare.com'],
    [mcp('https://mcp.acme.example/mcp', 'Acme Tickets'), 'Acme Tickets'],
    [{ toolkit: 'mcp:broken', label: 'broken', mcp: { url: 'not a url' } }, 'broken'],
  ])('%j → %s', (account, name) => { expect(appDisplayName(account)).toBe(name); });

  it('a name its person gave the account never renames the app', () => {
    expect(appDisplayName({ toolkit: 'gmail', label: 'Work mail' })).toBe('Gmail');
  });
});
