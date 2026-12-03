import { MessageFlags, RESTEvents, Routes, type REST } from "discord.js";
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
    const requestSignal = AbortSignal.any([signal]);
    const response: { status?: number; retries?: number } = {};
    responses.set(requestSignal, response);
    try {
      return await rest.post(Routes.channelMessages(channelId), {
        // Announcements link many GitHub pages; suppress the preview cards Discord would unfurl for each one.
        body: { content, nonce, enforce_nonce: true, allowed_mentions: { parse: [] }, flags: MessageFlags.SuppressEmbeds },
        signal: requestSignal,
      });
    } catch (error) {
      // REST emits the HTTP status before parsing the body and counts network and 5xx retries.
      const { status, retries } = response;
      if (retries === 0 && status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429) {
        throw new AnnouncementRejected(error instanceof Error ? error : new Error(String(error)));
      }
      throw error;
    } finally {
      responses.delete(requestSignal);
    }
  };
}
