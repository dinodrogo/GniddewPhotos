import { HttpError, NetworkError } from './errors';

export interface XhrRequest {
  method: 'POST' | 'PUT';
  url: string;
  body: Blob | FormData;
  onProgress?: (loaded: number) => void;
}

export interface XhrResponse {
  status: number;
  header(name: string): string | null;
}

// Mobile connections can silently stall when switching networks; treat a long
// silence as a network error so the retry logic can take over.
const STALL_TIMEOUT_MS = 90_000;

/** XHR instead of fetch because only XHR reports upload progress in every browser. */
export function sendXhr({ method, url, body, onProgress }: XhrRequest): Promise<XhrResponse> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let stalled = false;
    let watchdog: ReturnType<typeof setTimeout> | undefined;

    const armWatchdog = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => {
        stalled = true;
        xhr.abort();
      }, STALL_TIMEOUT_MS);
    };

    xhr.open(method, url);

    xhr.upload.onprogress = (event) => {
      armWatchdog();
      onProgress?.(event.loaded);
    };

    xhr.onloadend = () => clearTimeout(watchdog);

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve({ status: xhr.status, header: (name) => xhr.getResponseHeader(name) });
      } else if (xhr.status === 0) {
        reject(new NetworkError());
      } else {
        reject(new HttpError(xhr.status));
      }
    };
    xhr.onerror = () => reject(new NetworkError());
    xhr.ontimeout = () => reject(new NetworkError('Request timed out'));
    xhr.onabort = () => reject(new NetworkError(stalled ? 'Upload stalled' : 'Request aborted'));

    armWatchdog();
    xhr.send(body);
  });
}
