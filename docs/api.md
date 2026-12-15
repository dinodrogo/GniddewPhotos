# Upload API

All endpoints are `POST`, take a JSON body and return JSON. Every request carries the
event `code`. The base URL is the API Gateway HTTP API URL printed by `cdk deploy`
(`ApiUrl` output).

Errors use a non-2xx status and this body:

```json
{ "error": "invalid_code", "message": "Human readable text" }
```

| error               | status | meaning                                             |
| ------------------- | ------ | --------------------------------------------------- |
| `invalid_request`   | 400    | Malformed body or field                             |
| `invalid_code`      | 403    | Event code is wrong                                 |
| `not_found`         | 404    | Unknown route                                       |
| `file_too_large`    | 413    | Size above the limit for that kind of file          |
| `unsupported_type`  | 415    | Content type not allowed                            |
| `extension_mismatch`| 415    | File name extension not allowed or wrong kind       |
| `empty_file`        | 400    | Size is zero or not an integer                      |
| `server_error`      | 500    | Anything else                                       |

## `POST /verify`

Checks the event code and returns the size limits.

Request: `{ "code": "..." }`

Response:

```json
{ "ok": true, "maxImageBytes": 209715200, "maxVideoBytes": 4294967296 }
```

## `POST /uploads`

Starts an upload. `contentType` must be the type detected from the file bytes (see
`backend/lambda/shared/media.ts`). `guestName` is optional, at most 100 characters.
`fileName` is at most 255 characters.

Request:

```json
{ "code": "...", "fileName": "IMG_0001.HEIC", "contentType": "image/heic", "size": 2481923, "guestName": "Ana" }
```

Files up to 64 MiB get a presigned POST:

```json
{ "method": "post", "key": "uploads/2026-12-15/<uuid>.heic", "url": "https://...", "fields": { "key": "...", "Content-Type": "image/heic", "...": "..." } }
```

Send it as `multipart/form-data` to `url` with every entry of `fields` first and the
file last under the name `file`. S3 answers `204` on success.

Larger files get a multipart upload:

```json
{ "method": "multipart", "key": "uploads/2026-12-15/<uuid>.mov", "uploadId": "...", "partSize": 16777216, "partCount": 12 }
```

Part `n` (1-based) is bytes `[(n - 1) * partSize, min(n * partSize, size))`.

## `POST /uploads/parts`

Presigns part URLs, at most 50 part numbers per call. URLs are valid for one hour.

Request: `{ "code": "...", "key": "...", "uploadId": "...", "partNumbers": [1, 2, 3] }`

Response: `{ "urls": [{ "partNumber": 1, "url": "https://..." }] }`

`PUT` the raw part bytes to each URL and keep the `ETag` response header (S3 CORS exposes it).

## `POST /uploads/complete`

Request: `{ "code": "...", "key": "...", "uploadId": "...", "parts": [{ "partNumber": 1, "etag": "\"abc\"" }] }`

Response: `{ "ok": true, "key": "..." }`

## `POST /uploads/abort`

Request: `{ "code": "...", "key": "...", "uploadId": "..." }`

Response: `{ "ok": true }`
