// Never resolve a path or contact an origin supplied by a transcript or external feed.
export function inlineScreenshot(src: string | null): src is string {
  return !!src && src.length <= 1_048_576 && /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(src);
}
