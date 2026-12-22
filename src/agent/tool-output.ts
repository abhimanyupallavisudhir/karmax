/**
 * What a platform tool answers: text, or text with images (the desktop
 * tool's screenshots, wiki features/computer-use). Each rail turns it into its
 * own wire shape here, so an image reaches the model as an image, never as a
 * file path it must open in a second call.
 */
export interface ToolImage {
  /** base64, no data: prefix. */
  data: string;
  mimeType: string;
}

export type ToolOutput = string | { text: string; images: ToolImage[] };

export type ToolHandler = (args: any) => Promise<ToolOutput>;
export type ToolHandlers = Record<string, ToolHandler>;

/** A tool's answer with images (`{text, images}`), as handlers return it. */
export const isToolOutput = (value: unknown): value is Exclude<ToolOutput, string> =>
  !!value && typeof value === 'object' && typeof (value as { text?: unknown }).text === 'string'
  && Array.isArray((value as { images?: unknown }).images);

export const outputText = (output: ToolOutput): string => (typeof output === 'string' ? output : output.text);
export const outputImages = (output: ToolOutput): ToolImage[] => (typeof output === 'string' ? [] : output.images);

/** MCP `content` (Claude's in-process server, control-mcp.mjs). */
export function mcpContent(output: ToolOutput): Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> {
  return [{ type: 'text', text: outputText(output) },
    ...outputImages(output).map((image) => ({ type: 'image' as const, data: image.data, mimeType: image.mimeType }))];
}

/** Codex app-server `DynamicToolCallResponse.contentItems`. */
export function codexContentItems(output: ToolOutput): Array<{ type: 'inputText'; text: string } | { type: 'inputImage'; imageUrl: string }> {
  return [{ type: 'inputText', text: outputText(output) },
    ...outputImages(output).map((image) => ({ type: 'inputImage' as const, imageUrl: `data:${image.mimeType};base64,${image.data}` }))];
}

/** Anthropic Messages API `tool_result.content`: a string when there is no image. */
export function messagesToolResultContent(output: ToolOutput): string | Array<Record<string, unknown>> {
  if (typeof output === 'string' || !output.images.length) return outputText(output);
  return [{ type: 'text', text: output.text },
    ...output.images.map((image) => ({ type: 'image', source: { type: 'base64', media_type: image.mimeType, data: image.data } }))];
}

/** OpenAI Responses API `function_call_output.output`: a string when there is no image. */
export function responsesToolOutput(output: ToolOutput): string | Array<Record<string, unknown>> {
  if (typeof output === 'string' || !output.images.length) return outputText(output);
  return [{ type: 'input_text', text: output.text },
    ...output.images.map((image) => ({ type: 'input_image', image_url: `data:${image.mimeType};base64,${image.data}` }))];
}
