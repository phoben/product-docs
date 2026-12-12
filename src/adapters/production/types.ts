export type Material = {
  text: string;
  language?: string;
  images: { path: string; label: string; bytes: Buffer }[];
  sections?: { text: string; images: string[] }[];
};

export type ReaderFile = { path: string; bytes: Buffer };
export type Diagnostic = { code: string; file: string; line?: number; reference?: string };
export type Work = {
  entry: string;
  files: ReaderFile[];
  // 对应消费的材料及其可定位位置。当前样例将整份输入放在第 1 页。
  materialPage?: number;
  materialPages?: { section: number; page: number }[];
};

export type Maker = {
  format: string;
  version: string;
  allow: (path: string) => boolean;
  selectionSections?: true;
  render: (title: string, material: Material) => Work | Promise<Work>;
  inspect?: (file: ReaderFile, paths: ReadonlySet<string>, restricted: string[]) => Diagnostic[] | Promise<Diagnostic[]>;
};
