// @ts-nocheck
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });

(globalThis as any).window = dom.window;
(globalThis as any).document = dom.window.document;
(globalThis as any).DOMParser = dom.window.DOMParser;
(globalThis as any).XMLSerializer = dom.window.XMLSerializer;
(globalThis as any).Blob = dom.window.Blob;
try {
  (globalThis as any).navigator = dom.window.navigator;
} catch {
  // Node >=21 exposes a getter-only navigator; keep the built-in one.
}
if (!(globalThis as any).URL.createObjectURL) {
  (globalThis as any).URL.createObjectURL = () => 'blob:mock';
  (globalThis as any).URL.revokeObjectURL = () => {};
}
