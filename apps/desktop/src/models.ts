const NON_CHAT_MODEL = /(embedding|moderation|tts|transcribe|whisper|realtime|audio|image|dall|sora|search-api|gpt-live)/i;

/**
 * Provider model lists include embeddings, image generators, speech and
 * realtime endpoints. Those cannot be selected as the agent's coding model, so
 * keep them out of role and composer pickers.
 */
export function selectableChatModels(models: string[]): string[] {
  return models.filter((model) => !NON_CHAT_MODEL.test(model));
}
