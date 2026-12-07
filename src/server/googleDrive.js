// Minimal Google Drive client: just enough to upload a backup file. OAuth with a refresh token — not a service
// account — because a Service Account has no storage quota of its own on a regular (non-Workspace) Google Drive;
// Google rejects any file it tries to create there with "Service Accounts do not have storage quota." OAuth writes
// the file under the real account's own quota instead, the same account that generated the refresh token once via
// scripts/google-drive-auth.mjs. No googleapis dependency — plain fetch, same style as the Trello client.
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const UPLOAD_URL = 'https://www.googleapis.com/upload/drive/v3/files';

export const driveConfigured = () =>
  !!(process.env.GOOGLE_OAUTH_CLIENT_ID && process.env.GOOGLE_OAUTH_CLIENT_SECRET && process.env.GOOGLE_OAUTH_REFRESH_TOKEN && process.env.GOOGLE_DRIVE_BACKUP_FOLDER_ID);

let cached = null; // { token, exp } — Drive access tokens live ~1h; reused across calls in the same process
async function accessToken() {
  if (cached && cached.exp > Date.now() + 30000) return cached.token;
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_OAUTH_CLIENT_ID,
      client_secret: process.env.GOOGLE_OAUTH_CLIENT_SECRET,
      refresh_token: process.env.GOOGLE_OAUTH_REFRESH_TOKEN,
      grant_type: 'refresh_token',
    }),
  });
  if (!res.ok) throw new Error(`Google auth failed: ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  cached = { token: data.access_token, exp: Date.now() + data.expires_in * 1000 };
  return cached.token;
}

/** Uploads a buffer as a new file in the configured backup folder. Returns { id, name, size }. */
export async function uploadBackup(fileName, buffer, mimeType = 'application/gzip') {
  if (!driveConfigured()) throw new Error('Google Drive backup is not configured (GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET / GOOGLE_OAUTH_REFRESH_TOKEN / GOOGLE_DRIVE_BACKUP_FOLDER_ID)');
  const token = await accessToken();
  const boundary = `chronos-backup-${Date.now()}`;
  const metadata = { name: fileName, parents: [process.env.GOOGLE_DRIVE_BACKUP_FOLDER_ID] };
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`),
    buffer,
    Buffer.from(`\r\n--${boundary}--`),
  ]);
  const res = await fetch(`${UPLOAD_URL}?uploadType=multipart&fields=id,name,size`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': `multipart/related; boundary=${boundary}` },
    body,
  });
  if (!res.ok) throw new Error(`Drive upload failed: ${(await res.text()).slice(0, 300)}`);
  return res.json();
}
