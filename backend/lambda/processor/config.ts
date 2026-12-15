import { GetParameterCommand, type SSMClient } from '@aws-sdk/client-ssm';
import type { SizeLimits } from '../shared/media.js';
import type { OAuthClientConfig } from './oauth.js';

export interface ProcessorConfig {
  bucket: string;
  oauthParameter: string;
  limits: SizeLimits;
}

export interface GoogleSettings extends OAuthClientConfig {
  albumId: string;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`Environment variable ${name} is required`);
  return value;
}

function positiveInteger(env: NodeJS.ProcessEnv, name: string): number {
  const raw = required(env, name);
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Environment variable ${name} must be a positive integer`);
  }
  return value;
}

export function readConfig(env: NodeJS.ProcessEnv): ProcessorConfig {
  return {
    bucket: required(env, 'BUCKET_NAME'),
    oauthParameter: required(env, 'GOOGLE_OAUTH_PARAM'),
    limits: {
      maxImageBytes: positiveInteger(env, 'MAX_IMAGE_BYTES'),
      maxVideoBytes: positiveInteger(env, 'MAX_VIDEO_BYTES'),
    },
  };
}

export function parseGoogleSettings(json: string): GoogleSettings {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new Error('Google OAuth parameter is not valid JSON');
  }
  if (typeof value !== 'object' || value === null) throw new Error('Google OAuth parameter is not a JSON object');

  const record = value as Record<string, unknown>;
  const field = (name: keyof GoogleSettings): string => {
    const v = record[name];
    if (typeof v !== 'string' || v === '') throw new Error(`Google OAuth parameter is missing "${name}"`);
    return v;
  };
  return {
    clientId: field('clientId'),
    clientSecret: field('clientSecret'),
    refreshToken: field('refreshToken'),
    albumId: field('albumId'),
  };
}

export interface GoogleSettingsLoader {
  get(): Promise<GoogleSettings>;
  clear(): void;
}

/** Reads the SecureString parameter once per container; a failed read is not cached. */
export function createGoogleSettingsLoader(ssm: SSMClient, parameterName: string): GoogleSettingsLoader {
  let cached: Promise<GoogleSettings> | undefined;
  return {
    get() {
      cached ??= ssm
        .send(new GetParameterCommand({ Name: parameterName, WithDecryption: true }))
        .then((res) => {
          const json = res.Parameter?.Value;
          if (!json) throw new Error('Google OAuth parameter has no value');
          return parseGoogleSettings(json);
        })
        .catch((err: unknown) => {
          cached = undefined;
          throw err;
        });
      return cached;
    },
    clear() {
      cached = undefined;
    },
  };
}
