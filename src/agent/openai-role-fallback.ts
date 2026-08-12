import {
  ChatOpenAI,
  ChatOpenAICompletions,
  convertCompletionsDeltaToBaseMessageChunk,
  type ChatOpenAIFields,
} from "@langchain/openai";

type DeltaConversionInput = Parameters<
  typeof convertCompletionsDeltaToBaseMessageChunk
>[0];

/**
 * Keeps roleless OpenAI-compatible stream deltas on the assistant message path.
 * Some compatible providers omit `role` from the first delta, before LangChain
 * has established a default role.
 */
export function convertOpenWikiCompletionsDelta(
  input: DeltaConversionInput,
): ReturnType<typeof convertCompletionsDeltaToBaseMessageChunk> {
  return convertCompletionsDeltaToBaseMessageChunk({
    ...input,
    defaultRole: input.defaultRole ?? "assistant",
  });
}

class OpenWikiChatOpenAICompletions extends ChatOpenAICompletions {
  protected override _convertCompletionsDeltaToBaseMessageChunk(
    delta: DeltaConversionInput["delta"],
    rawResponse: DeltaConversionInput["rawResponse"],
    defaultRole?: DeltaConversionInput["defaultRole"],
  ): ReturnType<typeof convertCompletionsDeltaToBaseMessageChunk> {
    return convertOpenWikiCompletionsDelta({
      defaultRole,
      delta,
      includeRawResponse: this.__includeRawResponse,
      rawResponse,
    });
  }
}

/** Creates the OpenWiki ChatOpenAI variant with the role fallback installed. */
export function createOpenWikiChatOpenAI(fields: ChatOpenAIFields): ChatOpenAI {
  return new ChatOpenAI({
    ...fields,
    completions: new OpenWikiChatOpenAICompletions(fields),
  });
}
