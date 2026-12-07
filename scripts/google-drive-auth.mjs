// One-time setup: authorize this app against your own Google Drive and print a refresh token to put in .env.
// Needed because a Service Account has no storage quota on a personal Drive (only OAuth, as a real user, does).
//
// Before running this:
//   1. In Google Cloud Console (same project as before): APIs & Services -> Credentials -> + Create Credentials -> OAuth client ID.
//      - If asked, configure the OAuth consent screen first: User type "External", fill in the required fields,
//        add yourself as a test user (the app stays "Testing" — that's fine, it only needs to work for you).
//      - Application type: "Desktop app". Name it anything (e.g. "chronos-backup-cli"). Create.
//   2. Copy its Client ID and Client secret into .env as GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET.
//   3. Run: node scripts/google-drive-auth.mjs
//   4. A Google sign-in / consent page opens in your browser (or prints a URL to open manually). Approve it.
//   5. This script prints GOOGLE_OAUTH_REFRESH_TOKEN=... — paste that line into .env too, then restart the server.
import 'dotenv/config';
import http from 'node:http';
import { exec } from 'node:child_process';

const PORT = 53682;
const REDIRECT_URI = `http://127.0.0.1:${PORT}`;
const SCOPE = 'https://www.googleapis.com/auth/drive.file';

const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID;
const clientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET;
if (!clientId || !clientSecret) {
  console.error('Set GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET in .env first (from an OAuth "Desktop app" client in Google Cloud Console), then run this again.');
  process.exit(1);
}

const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
authUrl.searchParams.set('client_id', clientId);
authUrl.searchParams.set('redirect_uri', REDIRECT_URI);
authUrl.searchParams.set('response_type', 'code');
authUrl.searchParams.set('scope', SCOPE);
authUrl.searchParams.set('access_type', 'offline'); // required to get a refresh_token back
authUrl.searchParams.set('prompt', 'consent'); // forces a refresh_token even if you authorized this app before

console.log('\nOpen this URL and approve access (it should also open automatically):\n');
console.log(authUrl.toString());
console.log(`\nWaiting on http://127.0.0.1:${PORT} for Google to redirect back…\n`);
exec(`start "" "${authUrl.toString()}"`); // Windows; harmless if it fails — the URL above still works pasted manually

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, REDIRECT_URI);
  const code = url.searchParams.get('code');
  const error = url.searchParams.get('error');
  if (error) {
    res.end(`Authorization failed: ${error}. You can close this tab.`);
    console.error(`Authorization failed: ${error}`);
    server.close(); process.exit(1);
  }
  if (!code) { res.end('No code received.'); return; }
  res.end('Authorized. You can close this tab and go back to the terminal.');
  server.close();

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: REDIRECT_URI, grant_type: 'authorization_code' }),
  });
  const data = await tokenRes.json();
  if (!tokenRes.ok || !data.refresh_token) {
    console.error('\nDid not get a refresh token:', JSON.stringify(data, null, 2));
    console.error('\nIf you had already authorized this app before, Google may skip issuing a new refresh token.');
    console.error('Fix: go to https://myaccount.google.com/permissions, remove this app\'s access, then run this script again.');
    process.exit(1);
  }
  console.log('\nSuccess! Add this line to .env, then restart the server:\n');
  console.log(`GOOGLE_OAUTH_REFRESH_TOKEN=${data.refresh_token}`);
  console.log();
  process.exit(0);
});
server.listen(PORT);
