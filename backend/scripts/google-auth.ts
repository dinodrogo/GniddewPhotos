/**
 * One-time Google Photos authorization. Run from backend/: npx tsx scripts/google-auth.ts [--new-album]
 *
 * The owner of the Google account whose Photos storage receives the uploads signs in in the
 * browser. The refresh token and album id are stored in an SSM SecureString parameter that the
 * processor Lambda reads.
 */
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { GetParameterCommand, PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import dotenv from 'dotenv';

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const ALBUMS_URL = 'https://photoslibrary.googleapis.com/v1/albums';
const SCOPE = 'https://www.googleapis.com/auth/photoslibrary.appendonly';
const CALLBACK_TIMEOUT_MS = 10 * 60_000;

class SetupError extends Error {
  override readonly name = 'SetupError';
}

interface StoredSettings {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  albumId: string;
}

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new SetupError(
      `${name} is not set. Add it to backend/.env (see the OAuth client of type "Desktop app" in Google Cloud Console).`,
    );
  }
  return value;
}

function base64Url(bytes: Buffer): string {
  return bytes.toString('base64url');
}

function openBrowser(url: string): void {
  try {
    const child =
      process.platform === 'win32'
        ? spawn('cmd', ['/c', `start "" "${url}"`], { windowsVerbatimArguments: true, stdio: 'ignore', detached: true })
        : spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { stdio: 'ignore', detached: true });
    child.on('error', () => undefined);
    child.unref();
  } catch {
  }
}

function htmlPage(title: string, text: string): string {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${title}</title></head>` +
    `<body style="font-family:sans-serif;max-width:32rem;margin:4rem auto"><h1>${title}</h1><p>${text}</p></body></html>`;
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
}

function waitForCode(server: Server, expectedState: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new SetupError('Timed out waiting for the browser sign-in. Run the script again.')),
      CALLBACK_TIMEOUT_MS,
    );
    const finish = (result: () => void) => {
      clearTimeout(timer);
      result();
    };

    server.on('request', (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const params = url.searchParams;
      if (url.pathname !== '/' || !(params.has('state') || params.has('code') || params.has('error'))) {
        res.writeHead(404).end();
        return;
      }
      const reply = (status: number, title: string, text: string) =>
        res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' }).end(htmlPage(title, text));

      if (params.get('state') !== expectedState) {
        reply(400, 'Invalid request', 'The sign-in response did not match this session. Run the script again.');
        finish(() => reject(new SetupError('OAuth state mismatch; the sign-in response was not for this session.')));
        return;
      }

      const error = params.get('error');
      if (error) {
        reply(200, 'Authorization cancelled', 'You can close this tab.');
        const message =
          error === 'access_denied'
            ? 'Consent was denied in the browser. Run the script again and allow access to Google Photos.'
            : `Google returned an authorization error: ${error}`;
        finish(() => reject(new SetupError(message)));
        return;
      }

      const code = params.get('code');
      if (!code) {
        reply(400, 'Invalid request', 'No authorization code was returned. Run the script again.');
        finish(() => reject(new SetupError('Google redirected back without an authorization code.')));
        return;
      }

      reply(200, 'All set', 'Authorization complete. You can close this tab.');
      finish(() => resolve(code));
    });
  });
}

async function exchangeCode(
  clientId: string,
  clientSecret: string,
  code: string,
  verifier: string,
  redirectUri: string,
): Promise<{ accessToken: string; refreshToken: string }> {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
    }),
  });
  const payload = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const reason = typeof payload['error'] === 'string' ? payload['error'] : `HTTP ${res.status}`;
    const hint = reason === 'invalid_client' ? ' Check GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.' : '';
    throw new SetupError(`Exchanging the authorization code failed: ${reason}.${hint}`);
  }

  const scopes = typeof payload['scope'] === 'string' ? payload['scope'].split(' ') : [];
  if (!scopes.includes(SCOPE)) {
    throw new SetupError(
      'Access to Google Photos was not granted. Run the script again and tick the Google Photos permission.',
    );
  }
  const accessToken = payload['access_token'];
  const refreshToken = payload['refresh_token'];
  if (typeof accessToken !== 'string') throw new SetupError('The token response had no access token.');
  if (typeof refreshToken !== 'string' || refreshToken === '') {
    throw new SetupError(
      'Google did not return a refresh token. Remove this app under https://myaccount.google.com/permissions ' +
        'and run the script again.',
    );
  }
  return { accessToken, refreshToken };
}

async function createAlbum(accessToken: string, title: string): Promise<string> {
  const res = await fetch(ALBUMS_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ album: { title } }),
  });
  const payload = (await res.json().catch(() => ({}))) as { id?: unknown; error?: { message?: unknown } };
  if (!res.ok) {
    const message = typeof payload.error?.message === 'string' ? payload.error.message : `HTTP ${res.status}`;
    throw new SetupError(
      `Creating the album failed: ${message}. Make sure the Photos Library API is enabled in the Google Cloud project.`,
    );
  }
  if (typeof payload.id !== 'string') throw new SetupError('The album response had no id.');
  return payload.id;
}

function describeAwsError(err: unknown, action: string, parameterName: string): Error {
  if (!(err instanceof Error)) return new Error(String(err));
  if (err.name === 'AccessDeniedException' || err.name === 'AccessDenied') {
    return new SetupError(
      `AWS denied access to ${action} ${parameterName}. Use credentials allowed to call ssm:GetParameter and ` +
        'ssm:PutParameter on it (and kms:Encrypt/Decrypt if it uses a customer managed key). ' +
        'Select them with AWS_PROFILE and AWS_REGION.',
    );
  }
  if (err.name === 'CredentialsProviderError' || /credential/i.test(err.message)) {
    return new SetupError(`No usable AWS credentials found (${err.message}). Set AWS_PROFILE or run aws sso login.`);
  }
  if (/region/i.test(err.message)) {
    return new SetupError(`AWS region is not configured (${err.message}). Set AWS_REGION.`);
  }
  return err;
}

async function readExistingAlbumId(ssm: SSMClient, parameterName: string): Promise<string | undefined> {
  try {
    const res = await ssm.send(new GetParameterCommand({ Name: parameterName, WithDecryption: true }));
    const parsed = JSON.parse(res.Parameter?.Value ?? '{}') as Partial<StoredSettings>;
    return typeof parsed.albumId === 'string' && parsed.albumId !== '' ? parsed.albumId : undefined;
  } catch (err) {
    if (err instanceof Error && err.name === 'ParameterNotFound') return undefined;
    if (err instanceof SyntaxError) return undefined;
    throw describeAwsError(err, 'read', parameterName);
  }
}

async function main(): Promise<void> {
  dotenv.config({ path: join(import.meta.dirname, '..', '.env'), quiet: true });

  const clientId = requireEnv('GOOGLE_CLIENT_ID');
  const clientSecret = requireEnv('GOOGLE_CLIENT_SECRET');
  const albumTitle = process.env['GOOGLE_ALBUM_TITLE']?.trim() || 'Wedding';
  const parameterName = process.env['GOOGLE_OAUTH_PARAM']?.trim() || '/gniddew-photos/google-oauth';
  const forceNewAlbum = process.argv.includes('--new-album');

  const ssm = new SSMClient({});
  const existingAlbumId = forceNewAlbum ? undefined : await readExistingAlbumId(ssm, parameterName);

  const verifier = base64Url(randomBytes(32));
  const challenge = base64Url(createHash('sha256').update(verifier).digest());
  const state = base64Url(randomBytes(24));

  const server = createServer();
  try {
    const port = await listen(server);
    const redirectUri = `http://127.0.0.1:${port}`;
    const codePromise = waitForCode(server, state);

    const authUrl = new URL(AUTH_URL);
    authUrl.search = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: SCOPE,
      access_type: 'offline',
      prompt: 'consent',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state,
    }).toString();

    console.log('Sign in with the Google account whose Google Photos should receive the uploads.');
    console.log('If the browser does not open, open this URL:\n');
    console.log(`${authUrl.toString()}\n`);
    openBrowser(authUrl.toString());

    const code = await codePromise;
    const tokens = await exchangeCode(clientId, clientSecret, code, verifier, redirectUri);
    console.log('Authorization received.');

    let albumId: string;
    if (existingAlbumId) {
      albumId = existingAlbumId;
      console.log(`Reusing the album already stored in ${parameterName} (pass --new-album to create another).`);
    } else {
      albumId = await createAlbum(tokens.accessToken, albumTitle);
      console.log(`Created Google Photos album "${albumTitle}".`);
    }

    const settings: StoredSettings = { clientId, clientSecret, refreshToken: tokens.refreshToken, albumId };
    try {
      await ssm.send(
        new PutParameterCommand({
          Name: parameterName,
          Value: JSON.stringify(settings),
          Type: 'SecureString',
          Overwrite: true,
        }),
      );
    } catch (err) {
      throw describeAwsError(err, 'write', parameterName);
    }

    console.log(`\nSaved the Google settings to SSM parameter ${parameterName}.`);
    console.log('\nNext steps:');
    console.log(
      `- Share the album${existingAlbumId ? '' : ` "${albumTitle}"`} manually in the Google Photos app if guests ` +
        'should see it. The API can no longer share albums.',
    );
    console.log(
      '- The OAuth consent screen must be in "In production" publishing status. In "Testing" status the ' +
        'refresh token expires after 7 days and uploads stop until this script is run again.',
    );
    console.log(
      '- If you change the OAuth client, run again with --new-album: an app can only add to albums it created.',
    );
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

main().catch((err: unknown) => {
  console.error(`\nError: ${err instanceof Error ? err.message : String(err)}`);
  if (!(err instanceof SetupError) && err instanceof Error && err.stack) console.error(err.stack);
  process.exitCode = 1;
});
