export function element<T extends HTMLElement = HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

export function announce(node: HTMLElement, text: string) {
  node.textContent = text;
  node.hidden = !text;
}

export function parcelName(id: string): string {
  return `${id.slice(8, 10)} ${id.slice(10)}`;
}
import type { App } from "@modelcontextprotocol/ext-apps";

export type ToolResult = Awaited<ReturnType<App["callServerTool"]>>;


export function toolMessage(result: ToolResult, fallback: string): string {
  const message = result.content?.find((item) => item.type === "text");
  return message?.type === "text" ? message.text : fallback;
}
