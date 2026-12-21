import type { Diagnostic, Maker, Material } from './types.ts';

type PrintSkill = {
  renderPdf(title: string, material: Material, options: Parameters<Maker['render']>[2]):
    Promise<{ bytes: Buffer; materialPages: number[] }>;
};

export const pdfMaker: Maker = {
  format: 'pdf',
  version: 'ontowick-print-1.0.0',
  allow: path => path === 'manual.pdf',
  async render(title, material, options) {
    const { renderPdf }: PrintSkill = await import(new URL('../../../renderers/ontowick-print/print.mjs', import.meta.url).href);
    try {
      const { bytes, materialPages } = await renderPdf(title, material, options);
      return { entry: 'manual.pdf', files: [{ path: 'manual.pdf', bytes }], materialPages };
    } catch (error) {
      const failure = error as Error & { code?: string; diagnostics?: Diagnostic[] };
      if (typeof failure?.code === 'string' &&
          (failure.code.startsWith('PRINT_') || ['READER_CHECK_FAILED', 'INVALID_IMAGE'].includes(failure.code))) {
        return { code: failure.code, message: failure.message, diagnostics: failure.diagnostics };
      }
      throw error;
    }
  },
};
