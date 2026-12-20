import type { BoardStateInput, PairResponse } from "./types.ts";

export type FetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export class RelayError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(message: string, status: number, body: string) {
    super(message);
    this.name = "RelayError";
    this.status = status;
    this.body = body;
  }
}

export class ThreadDeckRelayClient {
  private readonly fetchFn: FetchLike;
  private readonly timeoutMs: number;

  constructor(options: { fetch?: FetchLike; timeoutMs?: number } = {}) {
    this.fetchFn = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  private normalizeBase(relayUrl: string): string {
    const trimmed = relayUrl.trim().replace(/\/+$/, "");
    if (!trimmed.startsWith("http://") && !trimmed.startsWith("https://")) {
      throw new Error(`Invalid relayUrl: must start with https:// or http://`);
    }
    return trimmed;
  }

  private async requestJson<T>(
    relayUrl: string,
    method: string,
    path: string,
    options: { token?: string; body?: unknown; signal?: AbortSignal } = {},
  ): Promise<T> {
    const url = `${this.normalizeBase(relayUrl)}${path}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const onExternalAbort = () => controller.abort();
    options.signal?.addEventListener("abort", onExternalAbort, { once: true });

    const headers: Record<string, string> = {
      accept: "application/json",
      "user-agent": "bb-plugin-threaddeck/0.1.0",
    };
    if (options.token) {
      headers.authorization = `Bearer ${options.token}`;
    }
    let bodyStr: string | undefined;
    if (options.body !== undefined) {
      headers["content-type"] = "application/json";
      bodyStr = JSON.stringify(options.body);
    }

    try {
      const resp = await this.fetchFn(url, {
        method,
        headers,
        body: bodyStr,
        signal: controller.signal,
      });
      const text = await resp.text();
      if (!resp.ok) {
        throw new RelayError(
          `Relay ${method} ${path} failed with HTTP ${resp.status}`,
          resp.status,
          text.slice(0, 300),
        );
      }
      return JSON.parse(text) as T;
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onExternalAbort);
    }
  }

  async createChannel(
    relayUrl: string,
    hostLabel: string,
    signal?: AbortSignal,
  ): Promise<PairResponse & { channelToken: string }> {
    const data = await this.requestJson<PairResponse>(relayUrl, "POST", "/v1/channels", {
      body: { hostLabel },
      signal,
    });
    if (!data.channelToken || !data.pairSecret || !data.pairCode) {
      throw new Error("Relay /v1/channels returned incomplete pairing payload");
    }
    return data as PairResponse & { channelToken: string };
  }

  async rePairChannel(
    relayUrl: string,
    channelToken: string,
    signal?: AbortSignal,
  ): Promise<PairResponse> {
    const data = await this.requestJson<PairResponse>(
      relayUrl,
      "POST",
      "/v1/channels/re-pair",
      { token: channelToken, body: {}, signal },
    );
    if (!data.pairSecret || !data.pairCode) {
      throw new Error("Relay /v1/channels/re-pair returned incomplete pairing payload");
    }
    return data;
  }

  async putBoard(
    relayUrl: string,
    channelToken: string,
    board: BoardStateInput,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; devicesDispatched?: number }> {
    return this.requestJson<{ ok: boolean; devicesDispatched?: number }>(
      relayUrl,
      "PUT",
      "/v1/board",
      { token: channelToken, body: board, signal },
    );
  }
}
