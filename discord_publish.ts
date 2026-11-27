import { DiscordAPIError, RESTEvents, Routes, type REST } from "discord.js";
import { AnnouncementRejected } from "./project_feed.ts";

export function createAnnouncementPublisher(rest: REST) {
  const responses = new WeakMap<AbortSignal, { status?: number; retries?: number }>();
  rest.on(RESTEvents.Response, ({ data, retries }, { status }) => {
    const response = data.signal && responses.get(data.signal);
    if (response) {
      response.status = status;
      response.retries = retries;
    }
  });

  return async (channelId: string, { content, nonce }: { content: string; nonce: string }, signal: AbortSignal) => {
    const response: { status?: number; retries?: number } = {};
    responses.set(signal, response);
    try {
      return await rest.post(Routes.channelMessages(channelId), {
        body: { content, nonce, enforce_nonce: true, allowed_mentions: { parse: [] } },
        signal,
      });
    } catch (error) {
      // A retry after a network error or 5xx may already have created the message.
      if (error instanceof DiscordAPIError && response.retries === 0 && response.status === error.status
        && error.status >= 400 && error.status < 500 && error.status !== 408) {
        throw new AnnouncementRejected(error);
      }
      throw error;
    } finally {
      responses.delete(signal);
    }
  };
}
