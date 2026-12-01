/**
 * Stand-in for `@deepseek-ai/dsh-llm`, the peer this plugin takes from the host.
 *
 * Only the two exports `index.js` imports are implemented, and the streaming
 * call is canned: the tests are about what the plugin does with an answer, not
 * about how a provider produces one.
 */
export const createUserMessage = (message) => ({ ...message, role: 'user' });

export class BlockAssembler {
  #blocks = [];

  push(chunk) {
    if (chunk !== null && typeof chunk === 'object' && chunk.type === 'text' && typeof chunk.text === 'string') {
      this.#blocks.push({ type: 'text', text: chunk.text });
    }
  }

  blocks() {
    return this.#blocks;
  }
}
