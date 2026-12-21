export type SlideSection = { text: string; images: { path: string; label: string; bytes: Buffer }[] };
export type DeckResult = { bytes: Buffer; pages: { section: number; part: number; page: number }[] };
export type Teaching = { goals?: string; practice?: string; speaker_notes?: string };
export function makeDeck(title: string, sections: SlideSection[], teaching?: Teaching): Promise<DeckResult>;
export function teachingOptions(input: unknown): Teaching;
export function ruleChunks(text: string): string[];
export function textHash(text: string): string;
