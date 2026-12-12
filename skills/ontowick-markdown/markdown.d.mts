type Image = { path: string; label: string; bytes: Buffer; sourcePath?: string };
type File = { path: string; bytes: Buffer };
type Diagnostic = { code: string; file: string; line?: number; section?: number };
type Section = { text: string; images: { path: string; sourcePath: string }[] };
type Materials = { text: string; images: Image[]; sections?: Section[] };
export function allowMarkdown(path: string): boolean;
export function buildMarkdown(title: string, material: Materials, restricted?: string[]): {
  entry: string; files: File[]; diagnostics: Diagnostic[]; chapterByMaterial: string[];
};
export function inspectMarkdown(file: File, paths: ReadonlySet<string>, restricted?: string[]): Diagnostic[];
