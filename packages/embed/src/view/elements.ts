type Child = Node | string | false | null | undefined;
type Attributes = Record<string, string | number | boolean | undefined | ((event: Event) => void)>;

/** Creates an element. Text is always added as text, never as HTML; a function is an event listener. */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attributes: Attributes = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (typeof value === 'function') element.addEventListener(name, value);
    else if (value === true) element.setAttribute(name, '');
    else if (value !== undefined && value !== false) element.setAttribute(name, String(value));
  }
  element.append(...children.filter((child): child is Node | string => child !== false && child !== null && child !== undefined));
  return element;
}

/** Recorded text, isolated so its direction cannot reorder the text around it. */
export const recorded = (text: string) => h('bdi', {}, text);

export const button = (label: string, onClick: (button: HTMLButtonElement) => void, className = 'button') => {
  const element: HTMLButtonElement = h('button', { type: 'button', class: className, click: () => onClick(element) }, label);
  return element;
};

let lastId = 0;
export const uniqueId = () => `lb${++lastId}`;
