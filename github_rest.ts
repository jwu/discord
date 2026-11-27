import { awaitWithContext, type Context } from "@earendil-works/chord/context";

const responseByteLimit = 512 * 1024;

export type GitHubRestOptions = { token?: string; fetcher?: typeof fetch };

export function githubHeaders(token?: string) {
  const headers: Record<string, string> = { Accept: "application/vnd.github+json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

export function cancelGitHubBody(response: Response) {
  void response.body?.cancel().catch(() => {});
}

export function fetchGitHubResponse(fetcher: typeof fetch, url: string, headers: Record<string, string>, context: Context) {
  const signal = context.abortSignal;
  signal?.throwIfAborted();
  const pending = fetcher(url, { method: "GET", headers, redirect: "error", signal }).then((response) => {
    if (signal?.aborted) cancelGitHubBody(response);
    return response;
  });
  // Attach the rejection handler even if the fetcher synchronously aborted the context.
  if (signal?.aborted) void pending.catch(() => {});
  return awaitWithContext(pending, context);
}

export async function readGitHubJson(body: ReadableStream<Uint8Array>, context: Context, deadline = Infinity): Promise<unknown> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  try {
    for (;;) {
      if (deadline !== Infinity && performance.now() >= deadline) return;
      context.abortSignal?.throwIfAborted();
      const { done, value } = await awaitWithContext(reader.read(), context);
      if (done) return JSON.parse(text + decoder.decode());
      bytes += value.byteLength;
      if (bytes > responseByteLimit) return;
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function githubText(value: unknown, limit: number, token?: string) {
  if (typeof value !== "string") return;
  const safe = (token ? value.replaceAll(token, "[已隐藏]") : value)
    .replace(/(?:[a-z][a-z\d+.-]*:\/\/|(?<![\w:/])\/\/|\bwww\.|\b(?:mailto|data|javascript):)[^\s<>"'`]+/gi, "[链接已省略]");
  return safe.length > limit ? `${safe.slice(0, limit - 1).toWellFormed()}…` : safe.toWellFormed();
}
