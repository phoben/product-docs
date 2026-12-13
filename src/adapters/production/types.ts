import type { ReferenceInput } from '../../core/artifacts/references.ts';

export type Material = {
  text: string;
  language?: string;
  images: { path: string; label: string; bytes: Buffer; sourcePath?: string }[];
  sections?: { text: string; images: { path: string; sourcePath: string }[] }[];
  selection?: {
    role: string; revision: number;
    items: { target: string; action?: string; images: { id: string; path: string; sha256: string }[] }[];
  };
};

export type ReaderFile = { path: string; bytes: Buffer };
export type Diagnostic = { code: string; file: string; line?: number; page?: number; reference?: string; section?: number };
export type Work = {
  entry: string;
  files: ReaderFile[];
  // 对应消费的材料及其可定位位置。当前样例将整份输入放在第 1 页。
  materialPage?: number;
  chapterByMaterial?: string[];
  diagnostics?: Diagnostic[];
  materialPages?: number[];
  references?: ReferenceInput[];
  review?: object;
  sectionPages?: { section: number; page: number }[];
};

export type MakerFailure = { code: string; message?: string; diagnostics?: Diagnostic[] };

export class MakerBlocked extends Error {
  readonly code: string;
  readonly diagnostics?: Diagnostic[];
  constructor(code: string, message: string, diagnostics?: Diagnostic[]) {
    super(message);
    this.code = code;
    this.diagnostics = diagnostics;
  }
}

export type Maker = {
  format: string;
  version: string;
  allow: (path: string) => boolean;
  selectionSections?: true;
  render: (title: string, material: Material, options: { settings?: unknown; version: string; restricted: string[]; referenceTexts: string[] }) =>
    Work | MakerFailure | Promise<Work | MakerFailure>;
  inspect?: (file: ReaderFile, paths: ReadonlySet<string>, restricted: string[]) => Diagnostic[] | Promise<Diagnostic[]>;
  checkRelease?: (work: Work, record: unknown) => void;
};
