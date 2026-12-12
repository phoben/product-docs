type Material = {
  text: string;
  language?: string;
  images: { path: string; label: string; bytes: Buffer }[];
};

export function siteFileAllowed(path: string): boolean;
export function renderSite(title: string, material: Material): {
  entry: string;
  materialPage: number;
  files: { path: string; bytes: Buffer }[];
};
