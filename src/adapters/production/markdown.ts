import { allowMarkdown, buildMarkdown, inspectMarkdown } from '../../../renderers/ontowick-markdown/markdown.mjs';
import type { Maker, Material, ReaderFile, Diagnostic, Work } from './types.ts';

const make: (title: string, material: Material, restricted: string[]) => Work = buildMarkdown;
const inspect: (file: ReaderFile, paths: ReadonlySet<string>, restricted: string[]) => Diagnostic[] = inspectMarkdown;

export const markdownMaker: Maker = {
  format: 'markdown',
  version: '1',
  allow: allowMarkdown,
  render: (title, material, { restricted }) => make(title, material, restricted),
  inspect,
};
