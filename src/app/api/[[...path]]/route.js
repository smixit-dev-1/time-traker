import { handle } from '../../../server/app.js';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60; // Vercel's hard cap on the Hobby plan — a full Trello sync of a large board can take close to this; Pro allows up to 300s

const handler = (request) => handle(request);
export { handler as GET, handler as HEAD, handler as POST, handler as PATCH, handler as PUT, handler as DELETE };
