// What opens over the whole window: it is put last in the page, and everything else is inert while it
// is open, so neither the keyboard nor the mouse gets past it. Several may be open; the last one
// opened is in front, in whichever order they close.

const open: HTMLElement[] = [];
/** Made inert here, and not by anything else. */
const behind = new Set<Element>();

function settle(): void {
  const front = open.at(-1);
  for (const el of [...behind]) {
    if (front && el !== front && el.isConnected) continue;
    el.removeAttribute('inert');
    behind.delete(el);
  }
  if (!front) return;
  for (const el of document.body.children) {
    if (el === front || el.hasAttribute('inert')) continue;
    el.setAttribute('inert', '');
    behind.add(el);
  }
}

/** Returns the way back, to be called before the keyboard is given back to what is behind. */
export function putInFront(node: HTMLElement): () => void {
  document.body.append(node);
  open.push(node);
  settle();
  return () => {
    const at = open.indexOf(node);
    if (at >= 0) open.splice(at, 1);
    node.remove();
    settle();
  };
}
