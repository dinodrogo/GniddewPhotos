# Gniddew Photos

A small, cheap guest upload page for weddings and other events. Guests scan a QR code,
pick photos and videos on their phone, and the files land in a Google Photos album the
couple owns. The page is available in English and Macedonian, and new languages are a
single file (see [frontend/README.md](frontend/README.md)).

```
Guest browser (Cloudflare Pages)
   |  1. POST /uploads (event code, name, type, size)
   v
API Gateway HTTP API -> API Lambda  --- returns presigned S3 POST or multipart URLs
   |
   |  2. browser uploads directly to S3
   v
S3 bucket (uploads/...) --ObjectCreated--> SQS --> Processor Lambda --> Google Photos album
                                            \--> DLQ (after 5 failed attempts)
```

- Files never pass through Lambda or API Gateway, so their payload limits do not apply.
  Files above 64 MiB use S3 multipart uploads with resumable parts.
- File types are checked twice: in the browser (extension plus magic bytes) and in the
  processor, which reads the first bytes of every object before sending it to Google.
  Anything that is not a real photo or video is tagged `status=rejected` and deleted after 7 days.
- S3 is only a pass-through: each file is deleted as soon as it is in Google Photos. Files
  that have not made it yet (for example while a transfer is being retried) stay until they do.
- With 100 GB of uploads the AWS bill stays around zero to a few cents; Google One storage is
  the main cost if the album goes past the free 15 GB.

## Repository layout

| Path        | What                                                         |
| ----------- | ------------------------------------------------------------ |
| `frontend/` | React upload page, deployed to Cloudflare Pages ([README](frontend/README.md)) |
| `backend/`  | AWS CDK app, API Lambda, processor Lambda, Google auth script |
| `docs/`     | API contract                                                 |

## Prerequisites

- Node.js 22 or newer
- An AWS account and credentials configured locally (`aws configure` or `AWS_PROFILE`)
- A Google account whose Google Photos storage will hold the album
- A Cloudflare account with the domain you want to use

## 1. Google Cloud setup (once)

1. Create a project at https://console.cloud.google.com.
2. Enable the **Photos Library API** (APIs and Services, Library).
3. Configure the OAuth consent screen (Google Auth Platform): user type External, add the
   scope `https://www.googleapis.com/auth/photoslibrary.appendonly`.
4. Under Audience, click **Publish app** so the status is **In production**. In testing
   mode Google expires refresh tokens after 7 days and uploads would silently stop.
   The app does not need verification; the account owner just clicks through the
   "Google hasn't verified this app" warning once.
5. Create an OAuth client ID of type **Desktop app**. Put its client ID and secret in
   `backend/.env`.

## 2. Deploy the backend

```sh
cd backend
cp .env.example .env    # fill it in
npm install
npm run bootstrap       # once per account and region
npm run deploy
```

Note the `ApiUrl` output. If you set `ALERT_EMAIL`, confirm the SNS subscription email.

## 3. Connect Google Photos

```sh
cd backend
npm run google-auth
```

A browser opens. The owner of the Google Photos account (not necessarily you) signs in
and approves access. The script creates the album and stores the refresh token and album
ID in SSM Parameter Store as a SecureString. Run it again any time the token is revoked;
it reuses the same album unless you pass `-- --new-album`.

Then open Google Photos and share the album manually if you want others to see it.

## 4. Deploy the frontend to Cloudflare Pages

```sh
cd frontend
cp .env.example .env    # set VITE_API_URL to the ApiUrl output, VITE_LOCALE to en or mk
npm install
npm run build
```

Either connect the repository in the Cloudflare dashboard (Workers and Pages, Create,
Pages, Connect to Git) with root directory `frontend`, build command `npm run build`,
output directory `dist`, and the `VITE_*` variables set as build environment variables,
or deploy from your machine with `npm run deploy` (uses Wrangler; on npm 12+ you may need
`npm install-scripts approve esbuild workerd` first). Add your custom domain
under the Pages project's Custom domains tab, and make sure that exact origin is in
`ALLOWED_ORIGINS` in `backend/.env` (redeploy the backend after changing it).

The frontend settings (`VITE_API_URL`, `VITE_EVENT_TITLE`, `VITE_EVENT_SUBTITLE`,
`VITE_LOCALE`) are baked in at build time, so in Cloudflare they must be build variables.
They are described in [frontend/README.md](frontend/README.md).

## 5. Print the QR code

Point it at `https://your-domain/?code=<EVENT_CODE>`. The page stores the code and
removes it from the address bar.

## Operations

- Failed transfers to Google end up in the dead letter queue (`DeadLetterQueueUrl`
  output). After fixing the cause, use "Start DLQ redrive" in the SQS console to retry them.
- Processor logs: CloudWatch log group of the `ProcessorFunction`.
- Files still waiting for Google Photos are in the S3 bucket under `uploads/`, with the
  original file name and guest name in the object metadata.
- `npm run destroy` removes the stack but keeps the bucket and its contents.

## Development

```sh
cd backend && npm test && npm run build && npm run synth
cd frontend && npm run dev
```

## Contributing a translation

All guest-facing text lives in `frontend/src/i18n/`. Copy `en.ts`, translate it, and
register it in `locales.ts`; the steps are in [frontend/README.md](frontend/README.md).
Pull requests with new languages are welcome.

## License

MIT. See [LICENSE](LICENSE).
