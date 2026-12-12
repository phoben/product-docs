import type { ReferenceInput } from '../../core/artifacts/references.ts';

export type Material = {
  text: string;
  language?: string;
  images: { path: string; label: string; bytes: Buffer }[];
  selection?: {
    role: string; revision: number;
    items: { target: string; action?: string; images: { id: string; path: string; sha256: string }[] }[];
  };
};

export type ReaderFile = { path: string; bytes: Buffer };
export type Diagnostic = { code: string; file: string; line?: number; reference?: string };
export type Work = {
  entry: string;
  files: ReaderFile[];
  // 对应消费的材料及其可定位位置。当前样例将整份输入放在第 1 页。
  materialPage?: number;
  references?: ReferenceInput[];
  review?: object;
};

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
  render: (title: string, material: Material, settings: unknown, restricted: string[]) => Work | Promise<Work>;
  inspect?: (file: ReaderFile, paths: ReadonlySet<string>) => Diagnostic[];
  checkRelease?: (work: Work, record: unknown) => void;
};
