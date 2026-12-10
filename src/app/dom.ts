export function element<T extends HTMLElement = HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

export function announce(node: HTMLElement, text: string) {
  node.textContent = text;
  node.hidden = !text;
}
