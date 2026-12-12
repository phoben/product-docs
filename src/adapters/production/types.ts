export type Material = {
  text: string;
  language?: string;
  images: { path: string; label: string; bytes: Buffer; sourcePath?: string }[];
  sections?: { text: string; images: { path: string; sourcePath: string }[] }[];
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
};

export type MakerFailure = { code: string; message?: string; diagnostics?: Diagnostic[] };

export type Maker = {
  format: string;
  version: string;
  allow: (path: string) => boolean;
  render: (title: string, material: Material, options: { version: string; restricted: string[]; referenceTexts: string[] }) =>
    Work | MakerFailure | Promise<Work | MakerFailure>;
  inspect?: (file: ReaderFile, paths: ReadonlySet<string>, restricted: string[]) => Diagnostic[];
};
